export const PROTOCOL_VERSION_3_0 = 0x00030000
export const PROTOCOL_VERSION_3_2 = 0x00030002

export const SSL_REQUEST_CODE = 0x04d2162f
export const CANCEL_REQUEST_CODE = 0x04d2162e
export const GSSENC_REQUEST_CODE = 0x04d21630

export function encodeProtocolVersion(major: number, minor: number): number {
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 0 || minor < 0) {
    throw new RangeError(`Invalid protocol version: ${major}.${minor}`)
  }
  return ((major & 0xffff) << 16) | (minor & 0xffff)
}

export function decodeProtocolVersion(code: number): { major: number; minor: number } {
  return {
    major: (code >>> 16) & 0xffff,
    minor: code & 0xffff,
  }
}
