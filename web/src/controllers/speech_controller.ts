// SPDX-FileCopyrightText: © 2026 Echosky (readeck ra_full and readeck ra_lite)
//
// SPDX-License-Identifier: AGPL-3.0-only

import {Controller} from "@hotwired/stimulus"

const BLOCKS = "p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, dt, dd, pre"
// Short chunks keep the wait before audio starts low (speech engines are
// roughly linear in input length); merging tiny sentences avoids choppy prosody.
const MIN_CHUNK = 60
const MAX_CHUNK = 280
// Chunks kept ready ahead of the one playing: at least MIN_AHEAD, and more
// (up to MAX_AHEAD, or BUFFER_SECONDS of listening) when the speech engine is
// barely faster than playback, e.g. Piper on a Raspberry Pi at 2×.
const MIN_AHEAD = 2
const MAX_AHEAD = 12
const BUFFER_SECONDS = 30
// Each paragraph starts with pieces of growing size, so audio begins quickly
// after Listen or a skip, and each piece is ready before the previous one
// has finished playing, even when the engine is slow.
const RAMP = [45, 90, 180]
const SPEEDS = [1, 1.25, 1.5, 1.75, 2, 0.75]
const SPEED_KEY = "readeck.speech.speed"
const OPTIONS_KEY = "readeck.speech.intro"
const INTRO_OPTIONS = ["title", "description", "site", "authors", "published", "readingTime"]
const ALL_OPTIONS = [...INTRO_OPTIONS, "wordHighlight"]
const WORD_HIGHLIGHT = "speech-word"

// The CSS Custom Highlight API lets us highlight words without touching the
// article's DOM (which annotations depend on).
const canHighlightWords
  = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined"

interface Segment {
  el: HTMLElement | null
  text: string
  para: number
  // Offset of text in the element's spoken text, or -1 when unknown.
  start: number
}

interface Clip {
  url: string
  words: {w: string, s: number, e: number}[]
}

interface Pending {
  clip: Promise<Clip>
  abort: AbortController
  done: boolean
  // Length of the audio at 1×, in seconds (0 until known).
  duration: number
}

interface Word {
  s: number
  range: Range
}

// TextMap is an element's text with whitespace collapsed, plus the DOM
// position of every character, so text offsets can be turned into Ranges.
interface TextMap {
  text: string
  nodes: Text[]
  offsets: number[]
}

let textMaps = new WeakMap<HTMLElement, TextMap>()

function textMap(el: HTMLElement): TextMap {
  const cached = textMaps.get(el)
  if (cached) {
    return cached
  }
  const m: TextMap = {text: "", nodes: [], offsets: []}
  let last: Text | null = null
  const space = (node: Text | null, off: number) => {
    if (node && m.text && !m.text.endsWith(" ")) {
      m.text += " "
      m.nodes.push(node)
      m.offsets.push(off)
    }
  }
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType == Node.ELEMENT_NODE) {
      if ((n as Element).tagName == "BR") {
        space(last, last ? Math.max(0, last.data.length - 1) : 0)
      }
      continue
    }
    const t = n as Text
    for (let i = 0; i < t.data.length; i++) {
      if (/\s/.test(t.data[i])) {
        space(t, i)
      } else {
        m.text += t.data[i]
        m.nodes.push(t)
        m.offsets.push(i)
      }
    }
    last = t
  }
  if (m.text.endsWith(" ")) {
    m.text = m.text.slice(0, -1)
    m.nodes.pop()
    m.offsets.pop()
  }
  textMaps.set(el, m)
  return m
}

// breakAt finds where to cut text to at most max characters: after a comma
// if there's one in the second half, otherwise at a space.
function breakAt(text: string, max: number): number {
  const comma = text.lastIndexOf(", ", max)
  if (comma > max / 2) {
    return comma + 1
  }
  const space = text.lastIndexOf(" ", max)
  return space > 10 ? space : max
}

// probeDuration reads an audio clip's length without playing it.
function probeDuration(url: string): Promise<number> {
  return new Promise((resolve) => {
    const a = new Audio()
    const done = (d: number) => {
      clearTimeout(timer)
      a.removeAttribute("src")
      resolve(d)
    }
    const timer = setTimeout(() => done(0), 3000)
    a.preload = "metadata"
    a.addEventListener("loadedmetadata", () => done(isFinite(a.duration) ? a.duration : 0), {once: true})
    a.addEventListener("error", () => done(0), {once: true})
    a.src = url
  })
}

// Reads the article aloud. Text is split into paragraphs (used for skipping
// and highlighting) and each paragraph into short chunks (used for audio
// requests). Nothing is fetched or played before an explicit user action.
export default class extends Controller<HTMLElement> {
  static override values = {
    url: String,
    root: String,
    header: String,
    title: String,
    description: String,
    site: String,
    authors: String,
    published: String,
    readingTime: Number,
    lang: String,
  }

  static override targets = ["launcher", "bar", "playIcon", "pauseIcon", "speed", "status", "option"]
  static classes = ["current", "hidden"]

  declare readonly urlValue: string
  declare readonly rootValue: string
  declare readonly headerValue: string
  declare readonly titleValue: string
  declare readonly descriptionValue: string
  declare readonly siteValue: string
  declare readonly authorsValue: string
  declare readonly publishedValue: string
  declare readonly readingTimeValue: number
  declare readonly langValue: string
  declare readonly barTarget: HTMLElement
  declare readonly playIconTarget: HTMLElement
  declare readonly pauseIconTarget: HTMLElement
  declare readonly speedTarget: HTMLElement
  declare readonly statusTarget: HTMLElement
  declare readonly optionTargets: HTMLInputElement[]
  declare readonly currentClass: string
  declare readonly hiddenClass: string

  declare audio: HTMLAudioElement | null
  declare segments: Segment[]
  declare paraCount: number
  declare idx: number
  declare cache: Map<number, Pending>
  declare speed: number
  declare generation: number
  declare words: Word[]
  declare rawWords: Clip["words"]
  declare wordIdx: number
  declare frame: number
  // Time the engine takes to make a second of audio (moving average).
  declare load: number

  override connect() {
    this.audio = null
    this.segments = []
    this.paraCount = 0
    this.idx = -1
    this.cache = new Map()
    this.generation = 0
    this.words = []
    this.rawWords = []
    this.wordIdx = -1
    this.frame = 0
    this.load = 0.3
    this.speed = parseFloat(localStorage.getItem(SPEED_KEY) || "1") || 1
    this.renderSpeed()
    this.loadOptions()
  }

  override disconnect() {
    this.close()
  }

  // --- actions ---------------------------------------------------------

  toggle() {
    if (!this.audio) {
      this.start()
      return
    }
    if (this.audio.paused) {
      this.audio.play().catch(() => {})
    } else {
      this.audio.pause()
    }
  }

  next() {
    if (!this.audio || this.idx < 0) {
      return
    }
    const target = this.firstOfPara(this.segments[this.idx].para + 1)
    if (target >= 0) {
      this.playAt(target)
    }
  }

  prev() {
    if (!this.audio || this.idx < 0) {
      return
    }
    const para = this.segments[this.idx].para
    const start = this.firstOfPara(para)
    // Restart the current paragraph unless we're already at its beginning.
    const target = this.idx > start ? start : this.firstOfPara(para - 1)
    this.playAt(target >= 0 ? target : 0)
  }

  cycleSpeed() {
    const i = SPEEDS.indexOf(this.speed)
    this.speed = SPEEDS[(i + 1) % SPEEDS.length]
    localStorage.setItem(SPEED_KEY, String(this.speed))
    if (this.audio) {
      this.audio.playbackRate = this.speed
    }
    this.renderSpeed()
  }

  saveOptions() {
    const opts: Record<string, boolean> = {}
    for (const el of this.optionTargets) {
      opts[el.dataset.option || ""] = el.checked
    }
    localStorage.setItem(OPTIONS_KEY, JSON.stringify(opts))
    // Word highlighting changes apply right away.
    this.stopWords()
    this.prepareWords()
  }

  close() {
    this.generation++
    this.stopWords()
    this.words = []
    if (this.audio) {
      this.audio.pause()
      this.audio.removeAttribute("src")
      this.audio.load()
      this.audio = null
    }
    this.evict(() => true)
    this.highlight(null)
    this.idx = -1
    if (this.barTarget.matches(":popover-open")) {
      this.barTarget.hidePopover()
    }
    this.setPlaying(false)
    if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState = "none"
    }
  }

  // --- playback --------------------------------------------------------

  start() {
    // The article DOM may have changed since last time (annotations, morphs).
    textMaps = new WeakMap()
    const intro = this.collectIntro()
    const introParas = intro.length ? intro[intro.length - 1].para + 1 : 0
    this.segments = [...intro, ...this.collectArticle(introParas)]
    if (this.segments.length == 0) {
      return
    }
    this.paraCount = this.segments[this.segments.length - 1].para + 1

    this.audio = new Audio()
    this.audio.preload = "auto"
    this.audio.addEventListener("play", () => {
      this.setPlaying(true)
      this.trackWords()
    })
    this.audio.addEventListener("pause", () => {
      this.setPlaying(false)
      this.stopWords()
    })
    this.audio.addEventListener("ended", () => {
      if (this.idx < this.segments.length - 1) {
        this.playAt(this.idx + 1)
      } else {
        this.close()
      }
    })

    this.barTarget.showPopover()
    this.setupMediaSession()

    // From the top of the article, include the intro; when resuming further
    // down, start at the paragraph on screen.
    const first = this.firstVisible(intro.length)
    this.playAt(first == intro.length ? 0 : first)
  }

  async playAt(i: number) {
    if (!this.audio) {
      return
    }
    const gen = ++this.generation
    this.idx = i
    const seg = this.segments[i]
    this.highlight(seg.el)
    this.audio.pause()
    this.words = []
    this.setWord(null)

    // Drop requests for chunks we no longer need so the speech engine,
    // which works one request at a time, isn't busy with stale work.
    // Requests still in flight that aren't next in line are dropped too, so the
    // engine starts on the chunk we need now.
    this.evict((k, p) => {
      if (k < i || k > i + MAX_AHEAD) {
        return true
      }
      if (p.done || k == i) {
        return false
      }
      for (let j = i; j < k; j++) {
        if (!this.cache.get(j)?.done) {
          return true
        }
      }
      return false
    })

    if (!this.cache.has(i)) {
      this.status("…")
    }
    let clip: Clip
    try {
      clip = await this.fetchAudio(i)
    } catch {
      if (gen == this.generation) {
        this.status("Audio unavailable")
      }
      return
    }
    if (gen != this.generation || !this.audio) {
      return
    }

    this.status(`${seg.para + 1} / ${this.paraCount}`)
    this.rawWords = clip.words
    this.audio.src = clip.url
    this.prepareWords()
    if (!this.words.length) {
      // Timings estimated from the audio need its duration.
      const audio = this.audio
      audio.addEventListener(
        "loadedmetadata",
        () => {
          if (gen == this.generation && !this.words.length) {
            this.prepareWords()
          }
        },
        {once: true},
      )
    }
    this.audio.playbackRate = this.speed
    this.audio.play().catch(() => this.setPlaying(false))

    // Prefetch one chunk at a time, in order, behind the current one.
    for (let n = 1; n <= MAX_AHEAD && i + n < this.segments.length; n++) {
      if (n > MIN_AHEAD && this.bufferedAhead(i, n) >= this.bufferTarget()) {
        break
      }
      try {
        await this.fetchAudio(i + n)
      } catch {
        break
      }
      if (gen != this.generation) {
        break
      }
    }
  }

  // bufferedAhead is how many seconds of listening are ready after chunk i,
  // counting the n-1 chunks that follow it.
  bufferedAhead(i: number, n: number): number {
    let total = 0
    for (let k = i + 1; k < i + n; k++) {
      total += this.cache.get(k)?.duration || 0
    }
    return total / this.speed
  }

  // bufferTarget is how much listening to keep ready. When the engine needs
  // less than a third of the playing time, two chunks are plenty.
  bufferTarget(): number {
    return this.load * this.speed < 0.35 ? 0 : BUFFER_SECONDS
  }

  fetchAudio(i: number): Promise<Clip> {
    const hit = this.cache.get(i)
    if (hit) {
      return hit.clip
    }
    const abort = new AbortController()
    const seg = this.segments[i]
    const pending: Pending = {clip: Promise.resolve({url: "", words: []}), abort, done: false, duration: 0}
    const started = performance.now()
    const clip = (async (): Promise<Clip> => {
      const res = await this.requestAudio(seg, abort)
      const took = (performance.now() - started) / 1000
      const duration = await probeDuration(res.url)
      if (duration > 0) {
        pending.duration = duration
        this.load = 0.6 * this.load + 0.4 * (took / duration)
      }
      pending.done = true
      return res
    })()
    clip.catch(() => {
      if (this.cache.get(i)?.abort === abort) {
        this.cache.delete(i)
      }
    })
    pending.clip = clip
    this.cache.set(i, pending)
    return clip
  }

  async requestAudio(seg: Segment, abort: AbortController): Promise<Clip> {
    const rsp = await fetch(this.urlValue, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        text: seg.text,
        speed: 1,
        words: canHighlightWords && seg.start >= 0 && this.options().wordHighlight,
      }),
      signal: abort.signal,
    })
    if (!rsp.ok) {
      throw new Error(`speech: ${rsp.status}`)
    }
    if ((rsp.headers.get("Content-Type") || "").includes("json")) {
      const data = await rsp.json()
      const bin = atob(data.audio)
      const buf = new Uint8Array(bin.length)
      for (let k = 0; k < bin.length; k++) {
        buf[k] = bin.charCodeAt(k)
      }
      return {
        url: URL.createObjectURL(new Blob([buf], {type: data.type || "audio/mpeg"})),
        words: data.words || [],
      }
    }
    return {url: URL.createObjectURL(await rsp.blob()), words: []}
  }

  evict(match: (k: number, p: Pending) => boolean) {
    for (const [k, p] of this.cache) {
      if (match(k, p)) {
        p.abort.abort()
        p.clip.then((c) => URL.revokeObjectURL(c.url)).catch(() => {})
        this.cache.delete(k)
      }
    }
  }

  // --- word highlighting -----------------------------------------------

  // locateWords finds each spoken word in the segment's text, in order, and
  // turns it into a DOM Range. Words that can't be found (e.g. numbers the
  // engine expanded) are skipped; the neighbouring words still line up.
  locateWords(seg: Segment, words: Clip["words"]): Word[] {
    if (!canHighlightWords || !seg.el || seg.start < 0 || !words.length) {
      return []
    }
    const map = textMap(seg.el)
    const res: Word[] = []
    let cursor = 0
    for (const w of words) {
      const token = w.w.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
      if (!token) {
        continue
      }
      const at = seg.text.indexOf(token, cursor)
      if (at < 0 || at - cursor > 40) {
        continue
      }
      cursor = at + token.length
      const a = seg.start + at
      const b = a + token.length - 1
      if (b >= map.nodes.length) {
        break
      }
      const range = document.createRange()
      range.setStart(map.nodes[a], map.offsets[a])
      range.setEnd(map.nodes[b], map.offsets[b] + 1)
      res.push({s: w.s, range})
    }
    return res
  }

  // prepareWords sets up word highlighting for the current chunk, using the
  // engine's timings when there are any, or estimating them (e.g. Piper).
  prepareWords() {
    this.words = []
    this.wordIdx = -1
    this.setWord(null)
    const seg = this.segments[this.idx]
    const audio = this.audio
    if (!audio || !seg || !this.options().wordHighlight) {
      return
    }
    this.words = this.locateWords(seg, this.rawWords)
    if (!this.words.length && isFinite(audio.duration) && audio.duration > 0) {
      this.words = this.locateWords(seg, this.estimateWords(seg.text, audio.duration))
    }
    if (!audio.paused) {
      this.trackWords()
    }
  }

  // estimateWords spreads the audio's duration over the words, weighted by
  // length, with extra time for the pause after punctuation.
  estimateWords(text: string, duration: number): Clip["words"] {
    const tokens = text.split(/\s+/).filter(Boolean)
    const weight = (t: string) =>
      t.replace(/[^\p{L}\p{N}]/gu, "").length
      + 2
      + (/[,;:–—]$/.test(t) ? 3 : 0)
      + (/[.!?…]["'”’)]*$/.test(t) ? 6 : 0)
    const total = tokens.reduce((n, t) => n + weight(t), 0)
    if (!total || duration <= 0) {
      return []
    }
    const lead = Math.min(0.15, duration * 0.03)
    const scale = (duration - 2 * lead) / total
    let at = lead
    return tokens.map((t) => {
      const s = at
      at += weight(t) * scale
      return {w: t, s, e: at}
    })
  }

  trackWords() {
    this.stopWords()
    if (!this.words.length || !this.options().wordHighlight) {
      return
    }
    const tick = () => {
      if (!this.audio || this.audio.paused) {
        this.frame = 0
        return
      }
      const t = this.audio.currentTime
      let i = -1
      while (i + 1 < this.words.length && this.words[i + 1].s <= t) {
        i++
      }
      if (i != this.wordIdx) {
        this.wordIdx = i
        this.setWord(i >= 0 ? this.words[i].range : null)
      }
      this.frame = requestAnimationFrame(tick)
    }
    this.frame = requestAnimationFrame(tick)
  }

  stopWords() {
    if (this.frame) {
      cancelAnimationFrame(this.frame)
      this.frame = 0
    }
  }

  setWord(range: Range | null) {
    if (!canHighlightWords) {
      return
    }
    if (range) {
      CSS.highlights.set(WORD_HIGHLIGHT, new Highlight(range))
    } else {
      CSS.highlights.delete(WORD_HIGHLIGHT)
    }
  }

  // --- text collection -------------------------------------------------

  collectIntro(): Segment[] {
    const opts = this.options()
    const header = document.querySelector<HTMLElement>(this.headerValue)
    const parts: [HTMLElement | null, string][] = []

    if (opts.title && this.titleValue) {
      parts.push([header?.querySelector<HTMLElement>("h1") || null, this.titleValue])
    }
    if (opts.description && this.descriptionValue) {
      parts.push([header?.querySelector<HTMLElement>("h1 + p") || null, this.descriptionValue])
    }

    const meta: string[] = []
    if (opts.site && this.siteValue) {
      meta.push(`From ${this.siteValue}.`)
    }
    const authors = this.authorsValue.split("\n").filter((a) => a.trim())
    if (opts.authors && authors.length) {
      meta.push(`By ${this.joinNames(authors)}.`)
    }
    if (opts.published && this.publishedValue) {
      const d = new Date(this.publishedValue)
      if (!isNaN(d.getTime())) {
        let fmt: Intl.DateTimeFormat
        try {
          fmt = new Intl.DateTimeFormat(this.langValue || undefined, {dateStyle: "long"})
        } catch {
          fmt = new Intl.DateTimeFormat(undefined, {dateStyle: "long"})
        }
        meta.push(`Published ${fmt.format(d)}.`)
      }
    }
    if (opts.readingTime && this.readingTimeValue > 0) {
      const m = this.readingTimeValue
      meta.push(`About ${m} ${m == 1 ? "minute" : "minutes"} to read.`)
    }
    if (meta.length) {
      parts.push([null, meta.join(" ")])
    }

    const res: Segment[] = []
    parts.forEach(([el, text], para) => {
      res.push(...this.segmentsFor(el, text.replace(/\s+/g, " ").trim(), para))
    })
    return res
  }

  collectArticle(firstPara: number): Segment[] {
    const root = document.querySelector(this.rootValue)
    if (!root) {
      return []
    }
    const res: Segment[] = []
    let para = firstPara
    for (const el of root.querySelectorAll<HTMLElement>(BLOCKS)) {
      // Keep the innermost block only, so nested lists or quotes are read once.
      if (el.querySelector(BLOCKS) || el.closest("[hidden]")) {
        continue
      }
      const text = textMap(el).text
      if (text.length < 2) {
        continue
      }
      res.push(...this.segmentsFor(el, text, para))
      para++
    }
    return res
  }

  segmentsFor(el: HTMLElement | null, text: string, para: number): Segment[] {
    const full = el ? textMap(el).text : ""
    let pos = 0
    return this.chunk(text).map((chunk) => {
      let start = -1
      if (el) {
        start = full.indexOf(chunk, pos)
        if (start >= 0) {
          pos = start + chunk.length
        }
      }
      return {el, text: chunk, para, start}
    })
  }

  // chunk splits text into sentence groups between MIN_CHUNK and MAX_CHUNK
  // characters, breaking overlong sentences at commas or spaces.
  chunk(text: string): string[] {
    const sentences = text.match(/[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)\s*/g) || [text]
    const out: string[] = []
    let cur = ""
    const flush = () => {
      if (cur.trim()) {
        out.push(cur.trim())
      }
      cur = ""
    }
    for (let s of sentences) {
      while (s.length > MAX_CHUNK) {
        const cut = Math.max(s.lastIndexOf(", ", MAX_CHUNK), s.lastIndexOf(" ", MAX_CHUNK))
        const at = cut > MAX_CHUNK / 3 ? cut + 1 : MAX_CHUNK
        flush()
        out.push(s.slice(0, at).trim())
        s = s.slice(at)
      }
      if (cur.length + s.length > MAX_CHUNK) {
        flush()
      }
      cur += s
      if (cur.length >= MIN_CHUNK) {
        flush()
      }
    }
    flush()

    const res: string[] = []
    let step = 0
    for (let c of out) {
      while (step < RAMP.length && c.length > RAMP[step] * 1.3) {
        const cut = breakAt(c, RAMP[step])
        res.push(c.slice(0, cut).trim())
        c = c.slice(cut).trim()
        step++
      }
      res.push(c)
      step++
    }
    return res
  }

  joinNames(names: string[]): string {
    if (names.length < 2) {
      return names.join("")
    }
    return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
  }

  firstOfPara(para: number): number {
    return this.segments.findIndex((s) => s.para == para)
  }

  firstVisible(introLength: number): number {
    const top = window.innerHeight * 0.15
    for (let i = introLength; i < this.segments.length; i++) {
      const el = this.segments[i].el
      if (el && el.getBoundingClientRect().bottom > top) {
        return i
      }
    }
    return introLength
  }

  // --- options ---------------------------------------------------------

  options(): Record<string, boolean> {
    let saved: Record<string, boolean> = {}
    try {
      saved = JSON.parse(localStorage.getItem(OPTIONS_KEY) || "{}")
    } catch {
      // Ignore a corrupt value: every option is then on.
    }
    const res: Record<string, boolean> = {}
    for (const k of ALL_OPTIONS) {
      res[k] = saved[k] !== false
    }
    return res
  }

  loadOptions() {
    const opts = this.options()
    for (const el of this.optionTargets) {
      el.checked = opts[el.dataset.option || ""] !== false
    }
  }

  // --- UI --------------------------------------------------------------

  highlight(el: HTMLElement | null) {
    for (const e of document.querySelectorAll(`.${this.currentClass}`)) {
      e.classList.remove(this.currentClass)
    }
    if (!el) {
      return
    }
    el.classList.add(this.currentClass)
    const r = el.getBoundingClientRect()
    if (r.top < 80 || r.bottom > window.innerHeight - 120) {
      el.scrollIntoView({block: "center", behavior: "smooth"})
    }
  }

  setPlaying(playing: boolean) {
    this.playIconTarget.classList.toggle(this.hiddenClass, playing)
    this.pauseIconTarget.classList.toggle(this.hiddenClass, !playing)
    if ("mediaSession" in navigator && this.audio) {
      navigator.mediaSession.playbackState = playing ? "playing" : "paused"
    }
  }

  setupMediaSession() {
    if (!("mediaSession" in navigator)) {
      return
    }
    navigator.mediaSession.metadata = new MediaMetadata({
      title: this.titleValue,
      artist: this.siteValue || "Readeck",
    })
    navigator.mediaSession.setActionHandler("play", () => this.audio?.play())
    navigator.mediaSession.setActionHandler("pause", () => this.audio?.pause())
    navigator.mediaSession.setActionHandler("nexttrack", () => this.next())
    navigator.mediaSession.setActionHandler("previoustrack", () => this.prev())
    navigator.mediaSession.setActionHandler("stop", () => this.close())
  }

  renderSpeed() {
    this.speedTarget.textContent = `${this.speed}×`
  }

  status(msg: string) {
    this.statusTarget.textContent = msg
  }
}
