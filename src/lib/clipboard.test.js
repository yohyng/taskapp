import { describe, it, expect, vi } from 'vitest'
import { htmlForCopy, copyImage, copyRows } from './clipboard.js'

// 置き場に載せる形（ブラウザーの ClipboardItem の代わり）
class Item {
  constructor(parts) { this.types = Object.keys(parts); this.parts = parts }
}

describe('コピーの中身', () => {
  it('画像の行は img、文字の行はそのまま', () => {
    expect(htmlForCopy([{ image: 'https://x.test/a.png' }, { text: 'めも' }]))
      .toBe('<div><img src="https://x.test/a.png" alt="" /></div><div>めも</div>')
  })

  it('記号は、そのまま書かない', () => {
    expect(htmlForCopy([{ text: '<b>&"' }])).toBe('<div>&lt;b&gt;&amp;&quot;</div>')
  })
})

describe('画像をコピーする', () => {
  const png = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })

  it('取りに行けたら、画像そのものを載せる', async () => {
    const write = vi.fn().mockResolvedValue()
    const fetcher = vi.fn().mockResolvedValue({ ok: true, blob: async () => png })
    expect(await copyImage('https://x.test/a.png', { fetcher, clipboard: { write }, Item })).toBe('image')
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0][0].types).toEqual(['image/png'])
  })

  it('取りに行けなければ、場所を指す HTML を載せる', async () => {
    const write = vi.fn().mockResolvedValue()
    const fetcher = vi.fn().mockRejectedValue(new Error('cors'))
    expect(await copyImage('https://x.test/a.png', { fetcher, clipboard: { write }, Item })).toBe('html')
  })

  it('どちらもだめなら、そう返す', async () => {
    const write = vi.fn().mockRejectedValue(new Error('no'))
    const fetcher = vi.fn().mockRejectedValue(new Error('cors'))
    expect(await copyImage('https://x.test/a.png', { fetcher, clipboard: { write }, Item })).toBe('failed')
  })

  it('クリップボードが使えない端末では、そう返す', async () => {
    expect(await copyImage('https://x.test/a.png', { clipboard: {}, Item })).toBe('unsupported')
  })
})

describe('何行かまとめてコピーする', () => {
  it('画像があれば HTML も載せる', async () => {
    const write = vi.fn().mockResolvedValue()
    const got = await copyRows([{ text: 'めも' }, { image: 'https://x.test/a.png' }], { clipboard: { write }, Item })
    expect(got).toBe('html')
  })

  it('文字だけなら、文字として扱う', async () => {
    const write = vi.fn().mockResolvedValue()
    expect(await copyRows([{ text: 'めも' }], { clipboard: { write }, Item })).toBe('text')
  })

  it('載せられなければ、文字で置く', async () => {
    const write = vi.fn().mockRejectedValue(new Error('no'))
    const writeText = vi.fn().mockResolvedValue()
    expect(await copyRows([{ image: 'https://x.test/a.png' }], { clipboard: { write, writeText }, Item })).toBe('text')
    expect(writeText).toHaveBeenCalledWith('https://x.test/a.png')
  })
})
