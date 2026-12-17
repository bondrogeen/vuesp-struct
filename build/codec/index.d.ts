import { type IProtocolField } from '../protocol/types.js';
export declare class StructCodecError extends Error {
    readonly path?: string | undefined;
    constructor(message: string, path?: string | undefined);
}
type TBytesAs = 'array' | 'hex';
export interface ICodecField {
    name: string;
    type: string;
    dimensions?: readonly number[];
}
export type ICodecStruct = readonly ICodecField[] | {
    readonly fields: readonly ICodecField[];
};
export interface ICodecOptions {
    enums?: Record<string, Record<string, number>>;
    structs: Record<string, ICodecStruct>;
    partialArrays?: boolean;
    countFields?: Record<string, string>;
    strict?: boolean;
    strictRanges?: boolean;
    bytesAs?: TBytesAs;
}
export interface IEncodeStructOptions {
    exactBytes?: boolean;
}
export interface IDecodeStructOptions {
    exact?: boolean;
}
export declare class StructCodec {
    private enums;
    private keyToIndex;
    private indexToKey;
    private structs;
    private keyStructs;
    private partialArrays;
    private countFields;
    private strict;
    private strictRanges;
    private bytesAs;
    init(options: ICodecOptions): this;
    get key(): Record<string, number>;
    get cmd(): Record<string, number>;
    hasStruct(name: string): boolean;
    structSize(name: string): number;
    sizeOf(key: string | number): number;
    set(key: string | number, data?: Record<string, unknown>): ArrayBuffer;
    get(buffer: ArrayBuffer): {
        key: number;
        object: Record<string, unknown>;
    } | null;
    encodeStruct(name: string, data?: Record<string, unknown>, options?: IEncodeStructOptions): ArrayBuffer;
    decodeStruct(name: string, buffer: ArrayBuffer | Uint8Array, options?: IDecodeStructOptions): Record<string, unknown>;
    private writeStruct;
    private writeArray;
    private writeValue;
    private writeChar;
    private normalizeByteArray;
    private parseHexBytes;
    private providedArrayLength;
    private readStruct;
    private readArray;
    private readValue;
    private readChar;
    private readHexBytes;
    private checkUnknownFields;
    private checkIntegerRange;
    private checkFiniteRange;
    private findCountField;
    private resolveCounterField;
    private validateCountFields;
    private requireStruct;
    private resolveKey;
    private resolveStruct;
    private createKeyOnlyStruct;
    private toNumber;
    private toLongNumber;
}
export type { IProtocolField };
