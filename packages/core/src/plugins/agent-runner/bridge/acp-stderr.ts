import { isUtf8 } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';

// npx 的 UTF-8 诊断和简体中文 cmd.exe 的 CP936 报错可能出现在同一条管道里。
function decodeLine(bytes: Buffer): string {
  if (!isUtf8(bytes)) {
    try {
      const text = new TextDecoder('gbk', { fatal: true }).decode(bytes);
      if (/\p{Script=Han}/u.test(text)) return text;
    } catch {
      // 非法字节或当前 Node 没有对应的 ICU 编码表：沿用 UTF-8 的替换行为。
    }
  }
  return bytes.toString('utf8');
}

/** 仅 Windows 的 ACP stderr 按行判断编码，避免把分片末尾未收全的 UTF-8 误判成 GBK。 */
export function createAcpStderrDecoder(platform: NodeJS.Platform = process.platform) {
  const utf8 = new StringDecoder('utf8');
  if (platform !== 'win32') return utf8;

  let pending: Buffer = Buffer.alloc(0);
  let longLine = false;
  return {
    write(chunk: Buffer): string {
      const data = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      let text = '';
      let start = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
        const line = data.subarray(start, end + 1);
        text += longLine ? utf8.write(line) : decodeLine(line);
        longLine = false;
        start = end + 1;
      }
      // 没有换行的长输出不能无限积压。超限后到下一个换行前沿用流式 UTF-8。
      pending = data.subarray(start);
      if (longLine || pending.length > 8_192) {
        longLine = true;
        text += utf8.write(pending);
        pending = Buffer.alloc(0);
      }
      return text;
    },
    end(): string {
      return longLine ? utf8.end() : decodeLine(pending);
    },
  };
}
