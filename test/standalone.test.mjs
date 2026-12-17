import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import StructCodec from '../build/index.js';
import { parseProtocol, parseSchema, StructCodecError } from '../build/index.js';

const dir = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(join(dir, 'fixtures', name), 'utf8');

const schemaSource = `
enum modeFlags : uint8_t {
  MODE_A = 1 << 0, // режим A
  MODE_B = 1 << 1,
};

struct Point {
  uint16_t x;
  uint16_t y;
};

struct Inner {
  uint8_t a;
  char label[4];
};

// Описание standalone-структуры.
struct Standalone {
  uint8_t version; // версия
  Point origin;
  Point points[2];
  char title[8];
  Inner inner;
  Inner list[2];
};
`;

const standalone = () => parseSchema(schemaSource, { file: 'standalone.h' });

const countSchemaSource = `
struct Attr {
  uint8_t id;
  uint8_t value;
};

struct InnerList {
  uint8_t count;
  uint8_t values[3];
};

struct Container {
  uint8_t attrCount;
  Attr attrs[4];
  uint8_t tagCount;
  uint8_t tags[4];
  InnerList inner;
};
`;

const countSchema = () => parseSchema(countSchemaSource, { file: 'count.h' });

const fullProtocol = () => parseProtocol(fixture('variants.h'), { file: 'variants.h' });

test('parseSchema разбирает заголовок без enum key', () => {
  const parsed = standalone();

  assert.equal(parsed.protocol, 2);
  assert.equal(parsed.enums.KEY, undefined);
  assert.deepEqual(parsed.enums.MODE, { A: 1, B: 2 });
  assert.deepEqual(parsed.flagGroups, ['MODE']);
  assert.equal(parsed.structs.Standalone.size, 36);
  assert.equal(parsed.descriptions['MODE.A'], 'режим A');
  assert.equal(parsed.descriptions['Standalone.version'], 'версия');
});

test('parseProtocol по умолчанию требует enum key, а с requireKey:false — нет', () => {
  assert.throws(() => parseProtocol(schemaSource), /не найден enum key/);
  assert.deepEqual(parseProtocol(schemaSource, { requireKey: false }), parseSchema(schemaSource));
});

test('parseSchema не вызывает validateMessageStructs', () => {
  const source = `
    enum key : uint8_t { KEY_A = 0 };
    struct A { uint32_t id; };
  `;

  assert.throws(() => parseProtocol(source), /первое поле структуры A должно быть "uint8_t key"/);
  const parsed = parseSchema(source);
  assert.equal(parsed.structs.A.size, 4);
});

test('parseSchema сохраняет descriptions, flagGroups и maxStructSize', () => {
  assert.deepEqual(parseSchema(fixture('protocol.h')), parseProtocol(fixture('protocol.h')));
  assert.throws(() => parseSchema(schemaSource, { maxStructSize: 8 }), /максимум 8/);
});

test('encodeStruct/decodeStruct/structSize/hasStruct на вложенной схеме без KEY', () => {
  const parsed = standalone();
  const codec = new StructCodec().init({ structs: parsed.structs });

  assert.equal(codec.hasStruct('Standalone'), true);
  assert.equal(codec.hasStruct('standalone'), false);
  assert.equal(codec.hasStruct('Missing'), false);
  assert.equal(codec.structSize('Standalone'), 36);
  assert.equal(codec.structSize('Point'), 4);
  assert.throws(() => codec.structSize('standalone'), /неизвестная структура "standalone"/);

  const payload = {
    version: 7,
    origin: { x: 10, y: 20 },
    points: [
      { x: 30, y: 40 },
      { x: 50, y: 60 },
    ],
    title: 'дом',
    inner: { a: 5, label: 'in' },
    list: [
      { a: 1, label: 'a' },
      { a: 2, label: 'b' },
    ],
  };

  const buffer = codec.encodeStruct('Standalone', payload);
  assert.equal(buffer.byteLength, 36);
  assert.deepEqual(codec.decodeStruct('Standalone', buffer), payload);

  const defaults = codec.decodeStruct('Standalone', codec.encodeStruct('Standalone'));
  assert.deepEqual(defaults, {
    version: 0,
    origin: { x: 0, y: 0 },
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 0 },
    ],
    title: '',
    inner: { a: 0, label: '' },
    list: [
      { a: 0, label: '' },
      { a: 0, label: '' },
    ],
  });

  assert.deepEqual(codec.decodeStruct('Point', codec.encodeStruct('Point', { x: 3, y: 4 })), { x: 3, y: 4 });
});

test('decodeStruct принимает Uint8Array со смещением и проверяет длину', () => {
  const parsed = standalone();
  const codec = new StructCodec().init({ structs: parsed.structs });

  const buffer = codec.encodeStruct('Point', { x: 258, y: 515 });
  const full = new Uint8Array(buffer);
  const padded = new Uint8Array(full.length + 2);
  padded.set(full, 2);

  assert.deepEqual(codec.decodeStruct('Point', padded.subarray(2, 2 + full.length)), { x: 258, y: 515 });
  assert.deepEqual(codec.decodeStruct('Point', new Uint8Array([...full, 9])), { x: 258, y: 515 });
  assert.deepEqual(codec.decodeStruct('Point', new Uint8Array([...full, 9]), { exact: false }), { x: 258, y: 515 });

  assert.throws(
    () => codec.decodeStruct('Point', new Uint8Array([...full, 9]), { exact: true }),
    (error) => error instanceof StructCodecError && /должен быть длиной 4 байт, получено 5/.test(error.message),
  );
  assert.throws(
    () => codec.decodeStruct('Point', new Uint8Array(full.slice(0, 3))),
    (error) => error instanceof StructCodecError && /Point короче ожидаемого \(3 < 4\)/.test(error.message),
  );
  assert.throws(() => codec.decodeStruct('Point', new Uint8Array(full.slice(0, 3)), { exact: true }), StructCodecError);
  assert.throws(() => codec.decodeStruct('Point', 'not-buffer'), /ожидался ArrayBuffer или Uint8Array/);
});

test('ошибки standalone-методов: неизвестная структура и неверный объект', () => {
  const parsed = standalone();
  const codec = new StructCodec().init({ structs: parsed.structs });

  assert.throws(
    () => codec.encodeStruct('Missing', {}),
    (error) => error instanceof StructCodecError && /неизвестная структура "Missing"/.test(error.message),
  );
  assert.throws(
    () => codec.decodeStruct('Missing', new ArrayBuffer(4)),
    (error) => error instanceof StructCodecError && /неизвестная структура "Missing"/.test(error.message),
  );
  assert.throws(() => codec.encodeStruct('Point', 42), /Point: ожидался объект/);
  assert.throws(
    () => codec.encodeStruct('Standalone', { points: [{ x: 1, y: 2 }] }),
    /Standalone\.points: ожидался массив длиной 2/,
  );
  assert.throws(
    () => codec.encodeStruct('Standalone', { inner: { label: 'toolong' } }),
    /Standalone\.inner\.label: строка длиннее 3 байт/,
  );
});

test('partialArrays + countFields: короткие массивы, автозаполнение счётчика и паддинг', () => {
  const parsed = countSchema();
  const codec = new StructCodec().init({
    structs: parsed.structs,
    partialArrays: true,
    countFields: { attrs: 'attrCount', tags: 'tagCount', 'InnerList.values': 'InnerList.count' },
  });

  const one = codec.decodeStruct('Container', codec.encodeStruct('Container', { attrs: [{ id: 1, value: 2 }], tags: [7] }));
  assert.equal(one.attrCount, 1);
  assert.deepEqual(one.attrs, [
    { id: 1, value: 2 },
    { id: 0, value: 0 },
    { id: 0, value: 0 },
    { id: 0, value: 0 },
  ]);
  assert.equal(one.tagCount, 1);
  assert.deepEqual(one.tags, [7, 0, 0, 0]);
  assert.deepEqual(one.inner, { count: 0, values: [0, 0, 0] });

  const empty = codec.decodeStruct('Container', codec.encodeStruct('Container', { attrs: [], tags: [] }));
  assert.equal(empty.attrCount, 0);
  assert.deepEqual(empty.attrs, [
    { id: 0, value: 0 },
    { id: 0, value: 0 },
    { id: 0, value: 0 },
    { id: 0, value: 0 },
  ]);
  assert.equal(empty.tagCount, 0);

  const two = codec.decodeStruct(
    'Container',
    codec.encodeStruct('Container', {
      attrs: [
        { id: 1, value: 10 },
        { id: 2, value: 20 },
      ],
      inner: { values: [9] },
    }),
  );
  assert.equal(two.attrCount, 2);
  assert.equal(two.inner.count, 1);
  assert.deepEqual(two.inner.values, [9, 0, 0]);

  const explicit = codec.decodeStruct(
    'Container',
    codec.encodeStruct('Container', {
      attrCount: 9,
      attrs: [{ id: 1, value: 2 }],
      inner: { count: 5, values: [4] },
    }),
  );
  assert.equal(explicit.attrCount, 9);
  assert.equal(explicit.inner.count, 5);
  assert.deepEqual(explicit.inner.values, [4, 0, 0]);
});

test('partialArrays: длина больше N и отсутствие опции', () => {
  const parsed = countSchema();
  const partial = new StructCodec().init({ structs: parsed.structs, partialArrays: true });

  assert.throws(
    () => partial.encodeStruct('Container', { attrs: [{}, {}, {}, {}, {}] }),
    (error) => error instanceof StructCodecError && /Container\.attrs: ожидался массив длиной не более 4/.test(error.message),
  );

  const legacy = new StructCodec().init({ structs: parsed.structs });
  assert.throws(
    () => legacy.encodeStruct('Container', { attrs: [{ id: 1, value: 2 }] }),
    /Container\.attrs: ожидался массив длиной 4/,
  );
});

test('countFields: ошибки конфигурации счётчика', () => {
  const parsed = countSchema();

  assert.throws(
    () =>
      new StructCodec().init({
        structs: parsed.structs,
        partialArrays: true,
        countFields: { attrs: 'missing' },
      }),
    (error) => error instanceof StructCodecError && /Container\.attrs: поле-счётчик "missing" не найдено/.test(error.message),
  );

  assert.throws(
    () =>
      new StructCodec().init({
        structs: parsed.structs,
        partialArrays: true,
        countFields: { tags: 'tagName' },
      }),
    (error) => error instanceof StructCodecError && /tagName/.test(error.message),
  );

  const badSource = `
    struct Bad {
      float count;
      uint8_t values[2];
    };
  `;
  const bad = parseSchema(badSource);
  assert.throws(
    () =>
      new StructCodec().init({
        structs: bad.structs,
        partialArrays: true,
        countFields: { values: 'count' },
      }),
    (error) => error instanceof StructCodecError && /Bad\.count: поле-счётчик "count" должно быть целочисленным/.test(error.message),
  );
});

test('strict: лишние ключи на верхнем уровне, во вложенных структурах и массивах', () => {
  const parsed = standalone();
  const strict = new StructCodec().init({ structs: parsed.structs, strict: true });

  assert.throws(
    () => strict.encodeStruct('Point', { x: 1, y: 2, extra: 3 }),
    (error) => error instanceof StructCodecError && error.path === 'Point.extra' && /неизвестное поле/.test(error.message),
  );
  assert.throws(
    () => strict.encodeStruct('Standalone', { inner: { a: 1, label: '', extra: 2 } }),
    (error) => error instanceof StructCodecError && error.path === 'Standalone.inner.extra',
  );
  assert.throws(
    () =>
      strict.encodeStruct('Standalone', {
        list: [
          { a: 1, label: '' },
          { a: 2, label: '', extra: 3 },
        ],
      }),
    (error) => error instanceof StructCodecError && error.path === 'Standalone.list[1].extra',
  );

  const loose = new StructCodec().init({ structs: parsed.structs, strict: false });
  const buffer = loose.encodeStruct('Standalone', { version: 1, extra: 99, inner: { a: 2, label: 'x', extra: 5 } });
  const decoded = loose.decodeStruct('Standalone', buffer);
  assert.equal(decoded.version, 1);
  assert.deepEqual(decoded.inner, { a: 2, label: 'x' });
});

test('strict: служебное key-поле сообщений не ломается', () => {
  const codec = new StructCodec().init({ ...fullProtocol(), strict: true });

  const buffer = codec.set('FULL', { key: 1, u8: 5, inner: { a: 1, b: 2 } });
  assert.equal(codec.get(buffer).object.u8, 5);
  assert.throws(
    () => codec.set('FULL', { unknown: 1 }),
    (error) => error instanceof StructCodecError && error.path === 'FULL.unknown',
  );
  assert.throws(
    () => codec.set('FULL', { inner: { a: 1, b: 2, extra: 3 } }),
    (error) => error instanceof StructCodecError && error.path === 'FULL.inner.extra',
  );
});

test('strictRanges: границы и выход за диапазоны целых', () => {
  const codec = new StructCodec().init({ ...fullProtocol(), strictRanges: true });

  assert.doesNotThrow(() =>
    codec.set('FULL', {
      i8: -128,
      u8: 255,
      i16: -32768,
      u16: 65535,
      i32: -2147483648,
      u32: 4294967295,
      u64: Number.MAX_SAFE_INTEGER,
      i64: Number.MIN_SAFE_INTEGER,
    }),
  );

  const cases = [
    ['u8', -1, 'uint8_t'],
    ['u8', 256, 'uint8_t'],
    ['i8', -129, 'int8_t'],
    ['i8', 128, 'int8_t'],
    ['u16', -1, 'uint16_t'],
    ['u16', 65536, 'uint16_t'],
    ['i16', -32769, 'int16_t'],
    ['i16', 32768, 'int16_t'],
    ['u32', -1, 'uint32_t'],
    ['u32', 4294967296, 'uint32_t'],
    ['i32', -2147483649, 'int32_t'],
    ['i32', 2147483648, 'int32_t'],
    ['u64', -1, 'uint64_t'],
    ['u64', 2 ** 64, 'uint64_t'],
    ['i64', -(2 ** 63) - 2048, 'int64_t'],
    ['i64', 2 ** 63, 'int64_t'],
  ];

  for (const [field, value, type] of cases) {
    assert.throws(
      () => codec.set('FULL', { [field]: value }),
      (error) => {
        assert.ok(error instanceof StructCodecError, `${field}=${value}`);
        assert.equal(error.path, `FULL.${field}`);
        assert.match(error.message, new RegExp(`значение .* вне диапазона ${type}`));
        return true;
      },
      `${field}=${value}`,
    );
  }

  const i64Min = -(2 ** 63);
  assert.doesNotThrow(() => codec.set('FULL', { i64: i64Min }));
  assert.throws(
    () => codec.set('FULL', { bytes: [1, 300, 3] }),
    (error) => error instanceof StructCodecError && error.path === 'FULL.bytes[1]',
  );
});

test('strictRanges: конечность float/double и legacy-режим', () => {
  const strict = new StructCodec().init({ ...fullProtocol(), strictRanges: true });

  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () => strict.set('FULL', { f32: value }),
      (error) => error instanceof StructCodecError && error.path === 'FULL.f32' && /float/.test(error.message),
    );
    assert.throws(
      () => strict.set('FULL', { f64: value }),
      (error) => error instanceof StructCodecError && error.path === 'FULL.f64' && /double/.test(error.message),
    );
  }
  assert.throws(() => strict.set('FULL', { f32: 1e39 }), StructCodecError);
  assert.doesNotThrow(() => strict.set('FULL', { f32: 1e30, f64: 1e300 }));

  const legacy = new StructCodec().init(fullProtocol());
  const buffer = legacy.set('FULL', { u8: 256, i8: 128, f32: Number.NaN });
  const { object } = legacy.get(buffer);
  assert.equal(object.u8, 0);
  assert.equal(object.i8, -128);
  assert.ok(Number.isNaN(object.f32));
});

test('bytesAs:hex: декодирование uint8_t[N] и кодирование из hex/Uint8Array/чисел', () => {
  const hex = new StructCodec().init({ ...fullProtocol(), bytesAs: 'hex' });

  const fromHex = hex.set('FULL', { bytes: '0a0bff', text: 'дом' });
  assert.deepEqual(hex.get(fromHex).object.bytes, '0a0bff');
  assert.equal(hex.get(fromHex).object.text, 'дом');

  const fromUpper = hex.set('FULL', { bytes: '0A0BFF' });
  assert.equal(hex.get(fromUpper).object.bytes, '0a0bff');

  const fromUint8 = hex.set('FULL', { bytes: new Uint8Array([1, 2, 255]) });
  assert.equal(hex.get(fromUint8).object.bytes, '0102ff');

  const fromNumbers = hex.set('FULL', { bytes: [0, 15, 16] });
  assert.equal(hex.get(fromNumbers).object.bytes, '000f10');

  for (const bad of ['abc', '0x01', '01 02', 'zz', '1g']) {
    assert.throws(
      () => hex.set('FULL', { bytes: bad }),
      (error) => error instanceof StructCodecError && error.path === 'FULL.bytes' && /hex-строка/.test(error.message),
      bad,
    );
  }
});

test('bytesAs:array по умолчанию и partialArrays для байтов', () => {
  const legacy = new StructCodec().init(fullProtocol());
  const fromHexLegacy = legacy.set('FULL', { bytes: '0102ff' });
  assert.deepEqual(legacy.get(fromHexLegacy).object.bytes, [1, 2, 255]);
  assert.deepEqual(legacy.get(legacy.set('FULL', { bytes: new Uint8Array([3, 4, 5]) })).object.bytes, [3, 4, 5]);

  assert.throws(() => legacy.set('FULL', { bytes: '0102' }), /FULL\.bytes: ожидался массив длиной 3/);

  const partial = new StructCodec().init({ ...fullProtocol(), partialArrays: true, bytesAs: 'hex' });
  assert.equal(partial.get(partial.set('FULL', { bytes: '0102' })).object.bytes, '010200');
  assert.equal(partial.get(partial.set('FULL', { bytes: new Uint8Array([7]) })).object.bytes, '070000');
  assert.equal(partial.get(partial.set('FULL', { bytes: [5] })).object.bytes, '050000');
  assert.equal(partial.get(partial.set('FULL', { bytes: '' })).object.bytes, '000000');
  assert.throws(() => partial.set('FULL', { bytes: '01020304' }), /FULL\.bytes: ожидался массив длиной не более 3/);

  const hexOnly = new StructCodec().init({ ...fullProtocol(), bytesAs: 'hex' });
  assert.throws(() => hexOnly.set('FULL', { text: 123 }), /FULL\.text: ожидалась строка/);
});
