const decoder = new TextDecoder();
const block = 512;

function field(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

export function untar(bytes: Uint8Array): { path: string; bytes: Uint8Array }[] {
  const files = [];
  let longName: string | undefined;
  for (let offset = 0; offset < bytes.length;) {
    const header = bytes.subarray(offset, offset + block);
    if (header.length !== block) throw new Error("Truncated tar header");
    if (header.every(byte => byte === 0)) break;
    const octal = field(header.subarray(124, 136)).trim();
    if (!/^[0-7]+$/.test(octal)) throw new Error("Invalid tar entry size");
    const size = parseInt(octal, 8);
    offset += block;
    const data = bytes.subarray(offset, offset + size);
    offset += Math.ceil(size / block) * block;
    if (offset > bytes.length) throw new Error("Truncated tar entry");
    const type = header[156];
    if (type === 76) {
      longName = field(data);
    } else if (type !== 120 && type !== 103) {
      if (type === 0 || type === 48) {
        const name = field(header.subarray(0, 100));
        const prefix = field(header.subarray(345, 500));
        files.push({ path: longName ?? (prefix ? prefix + "/" + name : name), bytes: data });
      }
      longName = undefined;
    }
  }
  return files;
}
