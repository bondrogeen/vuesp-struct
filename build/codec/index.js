import { PRIMITIVE_SIZES } from '../protocol/types.js';
export class StructCodecError extends Error {
    constructor(message, path) {
        super(path ? `${path}: ${message}` : message);
        this.path = path;
        this.name = 'StructCodecError';
    }
}
const INTEGER_TYPES = new Set(['uint8_t', 'int8_t', 'uint16_t', 'int16_t', 'uint32_t', 'int32_t', 'uint64_t', 'int64_t']);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const isPrimitive = (type) => Object.prototype.hasOwnProperty.call(PRIMITIVE_SIZES, type);
const product = (values) => values.reduce((acc, value) => acc * value, 1);
const emptyValue = (type, kind, dimensions, compile) => {
    if (type === 'char' && kind === 'scalar' && dimensions.length)
        return '';
    if (dimensions.length) {
        return new Array(dimensions[0]).fill(null).map(() => emptyValue(type, kind, dimensions.slice(1), compile));
    }
    if (kind === 'struct')
        return createEmptyObject(compile(type));
    if (type === 'char')
        return '';
    if (type === 'bool')
        return false;
    return 0;
};
const createEmptyObject = (compiled) => {
    const result = {};
    for (const field of compiled.fields) {
        result[field.name] = cloneValue(field.default);
    }
    return result;
};
const cloneValue = (value) => {
    if (Array.isArray(value))
        return value.map(cloneValue);
    if (value !== null && typeof value === 'object')
        return { ...value };
    return value;
};
export class StructCodec {
    constructor() {
        this.enums = {};
        this.keyToIndex = new Map();
        this.indexToKey = new Map();
        this.structs = new Map();
        this.keyStructs = new Map();
        this.partialArrays = false;
        this.countFields = {};
        this.strict = false;
        this.strictRanges = false;
        this.bytesAs = 'array';
    }
    init(options) {
        this.enums = options.enums ?? {};
        this.partialArrays = options.partialArrays === true;
        this.countFields = { ...(options.countFields ?? {}) };
        this.strict = options.strict === true;
        this.strictRanges = options.strictRanges === true;
        this.bytesAs = options.bytesAs === 'hex' ? 'hex' : 'array';
        this.structs.clear();
        this.keyStructs.clear();
        this.keyToIndex.clear();
        this.indexToKey.clear();
        const keys = this.enums.KEY ?? {};
        const compiledByRawName = new Map();
        const compile = (name) => {
            const cached = compiledByRawName.get(name);
            if (cached)
                return cached;
            const raw = options.structs[name];
            if (!raw)
                throw new StructCodecError(`неизвестная структура "${name}"`);
            const rawFields = 'fields' in raw ? raw.fields : raw;
            const fields = [];
            let offset = 0;
            for (const field of rawFields) {
                const itemSize = isPrimitive(field.type) ? PRIMITIVE_SIZES[field.type] : compile(field.type).size;
                const dimensions = [...(field.dimensions ?? [])];
                const size = itemSize * product(dimensions);
                const kind = isPrimitive(field.type) ? 'scalar' : 'struct';
                fields.push({
                    name: field.name,
                    offset,
                    size,
                    itemSize,
                    type: field.type,
                    kind,
                    dimensions,
                    default: emptyValue(field.type, kind, dimensions, compile),
                });
                offset += size;
            }
            const compiled = { name, size: offset, fields };
            compiledByRawName.set(name, compiled);
            return compiled;
        };
        for (const name of Object.keys(options.structs)) {
            this.structs.set(name, compile(name));
        }
        for (const [key, index] of Object.entries(keys)) {
            this.keyToIndex.set(key, index);
            this.indexToKey.set(index, key);
            const structName = [...this.structs.keys()].find((name) => name.toLowerCase() === key.toLowerCase());
            this.keyStructs.set(key, structName ? this.structs.get(structName) : this.createKeyOnlyStruct());
        }
        this.validateCountFields();
        return this;
    }
    get key() {
        return this.enums.KEY ?? {};
    }
    get cmd() {
        return this.enums.CMD ?? {};
    }
    hasStruct(name) {
        return this.structs.has(name);
    }
    structSize(name) {
        return this.requireStruct(name).size;
    }
    sizeOf(key) {
        return this.resolveStruct(key).size;
    }
    set(key, data) {
        const { name, index } = this.resolveKey(key);
        if (data === undefined) {
            const buffer = new ArrayBuffer(1);
            new DataView(buffer).setUint8(0, index);
            return buffer;
        }
        const struct = this.keyStructs.get(name) ?? this.createKeyOnlyStruct();
        const buffer = new ArrayBuffer(struct.size);
        const view = new DataView(buffer);
        if (struct.size >= 1)
            view.setUint8(0, index);
        this.writeStruct(struct, data, view, 0, name, [struct.name], 'message');
        return buffer;
    }
    get(buffer) {
        if (!(buffer instanceof ArrayBuffer))
            throw new StructCodecError('ожидался ArrayBuffer');
        if (buffer.byteLength < 1)
            throw new StructCodecError('пустое сообщение');
        const view = new DataView(buffer);
        const index = view.getUint8(0);
        const name = this.indexToKey.get(index);
        if (!name)
            throw new StructCodecError(`неизвестный ключ ${index}`);
        const struct = this.keyStructs.get(name) ?? this.createKeyOnlyStruct();
        if (buffer.byteLength < struct.size) {
            throw new StructCodecError(`сообщение ${name} короче ожидаемого (${buffer.byteLength} < ${struct.size})`);
        }
        return { key: index, object: this.readStruct(struct, view, 0) };
    }
    encodeStruct(name, data = {}, options = {}) {
        const struct = this.requireStruct(name);
        if (data === null || typeof data !== 'object' || Array.isArray(data)) {
            throw new StructCodecError('ожидался объект', name);
        }
        const buffer = new ArrayBuffer(struct.size);
        const view = new DataView(buffer);
        this.writeStruct(struct, data, view, 0, name, [struct.name], 'struct');
        if (options.exactBytes && buffer.byteLength !== struct.size) {
            throw new StructCodecError(`размер структуры ${name} не совпадает с ожидаемым (${buffer.byteLength} !== ${struct.size})`);
        }
        return buffer;
    }
    decodeStruct(name, buffer, options = {}) {
        const struct = this.requireStruct(name);
        let view;
        let length;
        if (buffer instanceof ArrayBuffer) {
            view = new DataView(buffer);
            length = buffer.byteLength;
        }
        else if (buffer instanceof Uint8Array) {
            view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
            length = buffer.byteLength;
        }
        else {
            throw new StructCodecError('ожидался ArrayBuffer или Uint8Array');
        }
        if (options.exact && length !== struct.size) {
            throw new StructCodecError(`буфер структуры ${name} должен быть длиной ${struct.size} байт, получено ${length}`);
        }
        if (length < struct.size) {
            throw new StructCodecError(`структура ${name} короче ожидаемого (${length} < ${struct.size})`);
        }
        return this.readStruct(struct, view, 0);
    }
    writeStruct(struct, data, view, base, path, segments, mode) {
        const autoCounters = new Map();
        if (this.partialArrays && Object.keys(this.countFields).length) {
            for (const field of struct.fields) {
                if (!field.dimensions.length)
                    continue;
                if (mode === 'message' && field.name === 'key')
                    continue;
                const mapping = this.findCountField(struct, field, segments, path);
                if (!mapping)
                    continue;
                const provided = data[field.name];
                if (provided === undefined || provided === null)
                    continue;
                const explicit = data[mapping.counterName];
                if (explicit !== undefined && explicit !== null)
                    continue;
                const providedLength = this.providedArrayLength(field, provided, `${path}.${field.name}`);
                autoCounters.set(mapping.counterName, Math.min(providedLength, field.dimensions[0]));
            }
        }
        if (this.strict)
            this.checkUnknownFields(struct, data, path, mode);
        for (const field of struct.fields) {
            if (mode === 'message' && field.name === 'key')
                continue;
            const fieldPath = `${path}.${field.name}`;
            let value;
            if (data[field.name] === undefined || data[field.name] === null) {
                value = autoCounters.has(field.name) ? autoCounters.get(field.name) : field.default;
            }
            else {
                value = data[field.name];
            }
            if (field.type === 'char' && field.kind === 'scalar' && field.dimensions.length) {
                this.writeChar(value, view, base + field.offset, field.size, fieldPath);
                continue;
            }
            const itemSegments = field.kind === 'struct' ? [...segments, field.name] : segments;
            if (!field.dimensions.length) {
                this.writeValue(field, value, view, base + field.offset, fieldPath, itemSegments, mode);
            }
            else {
                const normalized = this.normalizeByteArray(field, value, fieldPath);
                this.writeArray(field, field.dimensions, normalized, view, base + field.offset, fieldPath, field.default, itemSegments, mode);
            }
        }
    }
    writeArray(field, dimensions, value, view, offset, path, defaultValue, segments, mode) {
        const length = dimensions[0];
        if (!Array.isArray(value)) {
            throw new StructCodecError(`ожидался массив длиной ${length}`, path);
        }
        if (this.partialArrays) {
            if (value.length > length) {
                throw new StructCodecError(`ожидался массив длиной не более ${length}`, path);
            }
        }
        else if (value.length !== length) {
            throw new StructCodecError(`ожидался массив длиной ${length}`, path);
        }
        const rest = dimensions.slice(1);
        const stride = field.itemSize * product(rest);
        const defaults = Array.isArray(defaultValue) ? defaultValue : [];
        for (let i = 0; i < length; i += 1) {
            const itemPath = `${path}[${i}]`;
            const item = i < value.length ? value[i] : defaults[i];
            const itemDefault = defaults[i];
            if (rest.length)
                this.writeArray(field, rest, item, view, offset + i * stride, itemPath, itemDefault, segments, mode);
            else
                this.writeValue(field, item, view, offset + i * field.itemSize, itemPath, segments, mode);
        }
    }
    writeValue(field, value, view, offset, path, segments, mode) {
        if (field.kind === 'struct') {
            if (value === null || typeof value !== 'object')
                throw new StructCodecError('ожидался объект', path);
            this.writeStruct(this.structs.get(field.type), value, view, offset, path, segments, mode);
            return;
        }
        switch (field.type) {
            case 'uint8_t': {
                const number = this.toNumber(value, path);
                this.checkIntegerRange('uint8_t', number, path);
                view.setUint8(offset, number);
                return;
            }
            case 'int8_t': {
                const number = this.toNumber(value, path);
                this.checkIntegerRange('int8_t', number, path);
                view.setInt8(offset, number);
                return;
            }
            case 'bool':
                view.setUint8(offset, value ? 1 : 0);
                return;
            case 'char':
                this.writeChar(value, view, offset, field.itemSize, path);
                return;
            case 'uint16_t': {
                const number = this.toNumber(value, path);
                this.checkIntegerRange('uint16_t', number, path);
                view.setUint16(offset, number, true);
                return;
            }
            case 'int16_t': {
                const number = this.toNumber(value, path);
                this.checkIntegerRange('int16_t', number, path);
                view.setInt16(offset, number, true);
                return;
            }
            case 'uint32_t': {
                const number = this.toNumber(value, path);
                this.checkIntegerRange('uint32_t', number, path);
                view.setUint32(offset, number, true);
                return;
            }
            case 'int32_t': {
                const number = this.toNumber(value, path);
                this.checkIntegerRange('int32_t', number, path);
                view.setInt32(offset, number, true);
                return;
            }
            case 'float': {
                const number = Number(value ?? 0);
                this.checkFiniteRange('float', number, value, path);
                view.setFloat32(offset, number, true);
                return;
            }
            case 'uint64_t': {
                const number = this.toLongNumber(value, 'uint64_t', path);
                view.setBigUint64(offset, BigInt(number), true);
                return;
            }
            case 'int64_t': {
                const number = this.toLongNumber(value, 'int64_t', path);
                view.setBigInt64(offset, BigInt(number), true);
                return;
            }
            case 'double': {
                const number = Number(value ?? 0);
                this.checkFiniteRange('double', number, value, path);
                view.setFloat64(offset, number, true);
                return;
            }
            default:
                throw new StructCodecError(`неизвестный тип "${field.type}"`, path);
        }
    }
    writeChar(value, view, offset, length, path) {
        if (typeof value !== 'string')
            throw new StructCodecError('ожидалась строка', path);
        const bytes = textEncoder.encode(value);
        if (bytes.length >= length) {
            throw new StructCodecError(`строка длиннее ${length - 1} байт`, path);
        }
        for (let i = 0; i < length; i += 1)
            view.setUint8(offset + i, i < bytes.length ? bytes[i] : 0);
    }
    normalizeByteArray(field, value, path) {
        if (!(field.kind === 'scalar' && field.type === 'uint8_t' && field.dimensions.length === 1))
            return value;
        if (typeof value === 'string')
            return this.parseHexBytes(value, path);
        if (value instanceof Uint8Array)
            return Array.from(value);
        return value;
    }
    parseHexBytes(value, path) {
        if (value.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(value)) {
            throw new StructCodecError('ожидалась hex-строка (только [0-9a-fA-F], чётная длина)', path);
        }
        const result = [];
        for (let i = 0; i < value.length; i += 2)
            result.push(Number.parseInt(value.slice(i, i + 2), 16));
        return result;
    }
    providedArrayLength(field, value, path) {
        if (field.kind === 'scalar' && field.type === 'uint8_t' && field.dimensions.length === 1) {
            if (typeof value === 'string')
                return this.parseHexBytes(value, path).length;
            if (value instanceof Uint8Array)
                return value.length;
        }
        if (Array.isArray(value))
            return value.length;
        return 0;
    }
    readStruct(struct, view, base) {
        const result = {};
        for (const field of struct.fields) {
            if (field.type === 'char' && field.kind === 'scalar' && field.dimensions.length) {
                result[field.name] = this.readChar(view, base + field.offset, field.size);
                continue;
            }
            if (!field.dimensions.length) {
                result[field.name] = this.readValue(field, view, base + field.offset);
            }
            else if (this.bytesAs === 'hex' && field.kind === 'scalar' && field.type === 'uint8_t' && field.dimensions.length === 1) {
                result[field.name] = this.readHexBytes(view, base + field.offset, field.dimensions[0]);
            }
            else {
                result[field.name] = this.readArray(field, field.dimensions, view, base + field.offset);
            }
        }
        return result;
    }
    readArray(field, dimensions, view, offset) {
        const length = dimensions[0];
        const rest = dimensions.slice(1);
        const stride = field.itemSize * product(rest);
        const result = [];
        for (let i = 0; i < length; i += 1) {
            if (rest.length)
                result.push(this.readArray(field, rest, view, offset + i * stride));
            else
                result.push(this.readValue(field, view, offset + i * field.itemSize));
        }
        return result;
    }
    readValue(field, view, offset) {
        if (field.kind === 'struct')
            return this.readStruct(this.structs.get(field.type), view, offset);
        switch (field.type) {
            case 'uint8_t':
                return view.getUint8(offset);
            case 'int8_t':
                return view.getInt8(offset);
            case 'bool':
                return view.getUint8(offset) !== 0;
            case 'char':
                return this.readChar(view, offset, field.itemSize);
            case 'uint16_t':
                return view.getUint16(offset, true);
            case 'int16_t':
                return view.getInt16(offset, true);
            case 'uint32_t':
                return view.getUint32(offset, true);
            case 'int32_t':
                return view.getInt32(offset, true);
            case 'float':
                return view.getFloat32(offset, true);
            case 'uint64_t':
                return Number(view.getBigUint64(offset, true));
            case 'int64_t':
                return Number(view.getBigInt64(offset, true));
            case 'double':
                return view.getFloat64(offset, true);
            default:
                throw new StructCodecError(`неизвестный тип "${field.type}"`, field.name);
        }
    }
    readChar(view, offset, length) {
        const bytes = new Uint8Array(length);
        let size = 0;
        for (let i = 0; i < length; i += 1) {
            const byte = view.getUint8(offset + i);
            if (byte === 0)
                break;
            bytes[size] = byte;
            size += 1;
        }
        return textDecoder.decode(bytes.subarray(0, size));
    }
    readHexBytes(view, offset, length) {
        let hex = '';
        for (let i = 0; i < length; i += 1) {
            hex += view.getUint8(offset + i).toString(16).padStart(2, '0');
        }
        return hex;
    }
    checkUnknownFields(struct, data, path, mode) {
        if (data === null || typeof data !== 'object')
            return;
        const known = new Set(struct.fields.map((field) => field.name));
        if (mode === 'message')
            known.add('key');
        for (const key of Object.keys(data)) {
            if (!known.has(key))
                throw new StructCodecError('неизвестное поле', `${path}.${key}`);
        }
    }
    checkIntegerRange(type, value, path) {
        if (!this.strictRanges)
            return;
        let min;
        let max;
        switch (type) {
            case 'uint8_t':
                min = 0n;
                max = 255n;
                break;
            case 'int8_t':
                min = -128n;
                max = 127n;
                break;
            case 'uint16_t':
                min = 0n;
                max = 65535n;
                break;
            case 'int16_t':
                min = -32768n;
                max = 32767n;
                break;
            case 'uint32_t':
                min = 0n;
                max = 4294967295n;
                break;
            case 'int32_t':
                min = -2147483648n;
                max = 2147483647n;
                break;
            case 'uint64_t':
                min = 0n;
                max = 18446744073709551615n;
                break;
            case 'int64_t':
                min = -9223372036854775808n;
                max = 9223372036854775807n;
                break;
            default:
                return;
        }
        const big = BigInt(value);
        if (big < min || big > max) {
            throw new StructCodecError(`значение ${value} вне диапазона ${type} (${min}..${max})`, path);
        }
    }
    checkFiniteRange(type, value, raw, path) {
        if (!this.strictRanges)
            return;
        const finite = Number.isFinite(value) && (type === 'double' || Number.isFinite(Math.fround(value)));
        if (!finite) {
            throw new StructCodecError(`значение ${String(raw)} вне диапазона ${type} (ожидалось конечное число)`, path);
        }
    }
    findCountField(struct, field, segments, path) {
        if (!field.dimensions.length)
            return undefined;
        const candidates = [];
        const push = (value) => {
            if (!candidates.includes(value))
                candidates.push(value);
        };
        push([...segments, field.name].join('.'));
        push(`${struct.name}.${field.name}`);
        for (let i = segments.length - 1; i >= 1; i -= 1) {
            push([...segments.slice(i), field.name].join('.'));
        }
        push(field.name);
        for (const key of candidates) {
            const counterRaw = this.countFields[key];
            if (counterRaw === undefined)
                continue;
            return this.resolveCounterField(struct, field, segments, counterRaw, path);
        }
        return undefined;
    }
    resolveCounterField(struct, field, segments, counterRaw, path) {
        const fieldsByName = new Map(struct.fields.map((item) => [item.name, item]));
        const fieldPath = `${path}.${field.name}`;
        const candidates = [counterRaw];
        const prefixes = [[...segments].join('.'), struct.name];
        for (let i = segments.length - 1; i >= 1; i -= 1)
            prefixes.push(segments.slice(i).join('.'));
        for (const prefix of prefixes) {
            if (prefix && counterRaw.startsWith(`${prefix}.`))
                candidates.push(counterRaw.slice(prefix.length + 1));
        }
        let counterField;
        let counterName;
        for (const candidate of candidates) {
            const found = fieldsByName.get(candidate);
            if (found) {
                counterField = found;
                counterName = candidate;
                break;
            }
        }
        if (!counterField || !counterName) {
            throw new StructCodecError(`поле-счётчик "${counterRaw}" не найдено`, fieldPath);
        }
        if (counterField.dimensions.length || counterField.kind !== 'scalar' || !INTEGER_TYPES.has(counterField.type)) {
            throw new StructCodecError(`поле-счётчик "${counterName}" должно быть целочисленным скалярным полем`, `${path}.${counterName}`);
        }
        return { counterName };
    }
    validateCountFields() {
        if (!Object.keys(this.countFields).length)
            return;
        const walk = (struct, segments, path, stack) => {
            if (stack.has(struct.name))
                return;
            const nextStack = new Set(stack);
            nextStack.add(struct.name);
            for (const field of struct.fields) {
                if (field.dimensions.length)
                    this.findCountField(struct, field, segments, path);
                if (field.kind === 'struct') {
                    const nested = this.structs.get(field.type);
                    if (nested)
                        walk(nested, [...segments, field.name], `${path}.${field.name}`, nextStack);
                }
            }
        };
        for (const struct of this.structs.values())
            walk(struct, [struct.name], struct.name, new Set());
    }
    requireStruct(name) {
        const struct = this.structs.get(name);
        if (!struct)
            throw new StructCodecError(`неизвестная структура "${name}"`);
        return struct;
    }
    resolveKey(key) {
        if (typeof key === 'number') {
            const name = this.indexToKey.get(key);
            if (!name)
                throw new StructCodecError(`неизвестный ключ ${key}`);
            return { name, index: key };
        }
        const index = this.keyToIndex.get(key);
        if (index === undefined)
            throw new StructCodecError(`неизвестный ключ "${key}"`);
        return { name: key, index };
    }
    resolveStruct(key) {
        const { name } = this.resolveKey(key);
        return this.keyStructs.get(name) ?? this.createKeyOnlyStruct();
    }
    createKeyOnlyStruct() {
        return {
            name: 'KeyOnly',
            size: 1,
            fields: [{ name: 'key', offset: 0, size: 1, itemSize: 1, type: 'uint8_t', kind: 'scalar', dimensions: [], default: 0 }],
        };
    }
    toNumber(value, path) {
        const number = typeof value === 'boolean' ? Number(value) : typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
        if (typeof number !== 'number' || !Number.isFinite(number)) {
            throw new StructCodecError('ожидалось число', path);
        }
        return Math.trunc(number);
    }
    toLongNumber(value, type, path) {
        const raw = Number(value ?? 0);
        const number = Math.trunc(raw);
        if (this.strictRanges && !Number.isFinite(raw)) {
            throw new StructCodecError(`значение ${String(value)} вне диапазона ${type} (ожидалось конечное число)`, path);
        }
        this.checkIntegerRange(type, number, path);
        return number;
    }
}
