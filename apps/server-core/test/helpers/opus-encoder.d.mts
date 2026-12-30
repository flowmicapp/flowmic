export type OpusEncode = (pcm: Int16Array) => Uint8Array;
export declare function newOpusEncoder(bitrate?: number): OpusEncode;
export declare function packOpus(packets: readonly Uint8Array[]): string;
export declare function opusPieces(encode: OpusEncode, pcm: Int16Array, samplesPerPiece?: number): { opus_b64: string; samples: number }[];
