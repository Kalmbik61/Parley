/** Longest suffix of `data` that is a proper prefix of a protected value; text is already bounded to 16 KiB. */
export function protectedSuffixLength(values: Iterable<Uint8Array | string>, data: Uint8Array): number {
  const hay = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (hay.length === 0) return 0;
  let hold = 0;
  for (const value of values) {
    const needle = Buffer.from(value);
    const limit = Math.min(needle.length - 1, hay.length);
    for (let pos = hay.indexOf(needle[0]!, hay.length - limit); pos !== -1 && pos <= hay.length - hold - 1; pos = hay.indexOf(needle[0]!, pos + 1)) {
      const length = hay.length - pos;
      if (needle[length - 1] === hay[hay.length - 1] && needle.subarray(0, length).equals(hay.subarray(pos))) hold = length;
    }
  }
  return hold;
}

export function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}
