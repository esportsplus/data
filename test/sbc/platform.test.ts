import { describe, expect, it } from 'vitest';
import { allocBuf, browser, byteLen, copyBuf, readBI64, readStr, writeBI64, writeUtf8 } from '../../src/sbc/platform';


// The suite runs under Node, so the module-level bindings are the Buffer ones. `browser` holds their
// twins, exercised here so the DataView/TextEncoder/TextDecoder branch runs too.
describe('platform bindings', () => {
    let texts = ['', 'a', 'hello world', 'exactly 16 chars', 'seventeen chars!!', 'é', 'añb', '日本語テキスト', '😀 mixed ascii', '\uFEFFbom', '\u0000', 'x'.repeat(5000), 'é'.repeat(300), '\ud800', 'a\udc00b', '\ud800é'];

    it('agree on string sizes and bytes', () => {
        for (let text of texts) {
            let size = byteLen(text),
                node = allocBuf(size + 8),
                web = browser.allocBuf(size + 8);

            expect(browser.byteLen(text)).toBe(size);
            expect(writeUtf8.call(node, text, 3, size)).toBe(size);
            expect(browser.writeUtf8.call(web, text, 3, size)).toBe(size);
            expect([...web]).toEqual([...node]);
        }
    });

    it('agree on reading strings, from Buffers and plain Uint8Arrays', () => {
        for (let text of texts) {
            let bytes = new TextEncoder().encode(' '.repeat(3) + text),
                expected = text.toWellFormed();

            for (let read of [readStr, browser.readStr]) {
                expect(read(bytes, 3, bytes.length - 3)).toBe(expected);
                expect(read(Buffer.from(bytes), 3, bytes.length - 3)).toBe(expected);
            }
        }
    });

    it('agree on 64-bit integers, also on a view into a larger buffer', () => {
        for (let value of [0n, 1n, -1n, 2n ** 63n - 1n, -(2n ** 63n)]) {
            let node = allocBuf(24).subarray(5),
                web = browser.allocBuf(24).subarray(5);

            writeBI64.call(node, value, 2);
            browser.writeBI64.call(web, value, 2);
            expect([...web]).toEqual([...node]);
            expect(readBI64.call(node, 2)).toBe(value);
            expect(browser.readBI64.call(web, 2)).toBe(value);
        }
    });

    it('agree on copying a range', () => {
        let source = Buffer.from(Array.from({ length: 20 }, (_, i) => i)),
            node = allocBuf(20).fill(0),
            web = browser.allocBuf(20);

        copyBuf(source, node, 4, 2, 9);
        browser.copyBuf(source, web, 4, 2, 9);
        expect([...web]).toEqual([...node]);
        expect([...web.subarray(4, 11)]).toEqual([2, 3, 4, 5, 6, 7, 8]);
    });
});
