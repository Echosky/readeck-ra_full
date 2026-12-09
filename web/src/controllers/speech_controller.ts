// SPDX-FileCopyrightText: © 2026 Readeck contributors
//
// SPDX-License-Identifier: AGPL-3.0-only

import {Controller} from "@hotwired/stimulus"

const BLOCKS = "p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, dt, dd, pre"
// Short chunks keep the wait before audio starts low (speech engines are
// roughly linear in input length); merging tiny sentences avoids choppy prosody.
const MIN_CHUNK = 60
const MAX_CHUNK = 280
const PREFETCH = 2
const SPEEDS = [1, 1.25, 1.5, 1.75, 2, 0.75]
const SPEED_KEY = "readeck.speech.speed"
const OPTIONS_KEY = "readeck.speech.intro"
const INTRO_OPTIONS = ["title", "description", "site", "authors", "published", "readingTime"]

interface Segment {
  el: HTMLElement | null
  text: string
  para: number
}

interface Pending {
  url: Promise<string>
  abort: AbortController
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
  static override classes = ["current", "hidden"]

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

  override connect() {
    this.audio = null
    this.segments = []
    this.paraCount = 0
    this.idx = -1
    this.cache = new Map()
    this.generation = 0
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
  }

  close() {
    this.generation++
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
    const intro = this.collectIntro()
    const introParas = intro.length ? intro[intro.length - 1].para + 1 : 0
    this.segments = [...intro, ...this.collectArticle(introParas)]
    if (this.segments.length == 0) {
      return
    }
    this.paraCount = this.segments[this.segments.length - 1].para + 1

    this.audio = new Audio()
    this.audio.preload = "auto"
    this.audio.addEventListener("play", () => this.setPlaying(true))
    this.audio.addEventListener("pause", () => this.setPlaying(false))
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

    // Drop requests for chunks we no longer need so the speech engine,
    // which works one request at a time, isn't busy with stale work.
    this.evict((k) => k < i || k > i + PREFETCH)

    if (!this.cache.has(i)) {
      this.status("…")
    }
    let src: string
    try {
      src = await this.fetchAudio(i)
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
    this.audio.src = src
    this.audio.playbackRate = this.speed
    this.audio.play().catch(() => this.setPlaying(false))

    // Prefetch one chunk at a time, in order, behind the current one.
    for (let n = 1; n <= PREFETCH && i + n < this.segments.length; n++) {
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

  fetchAudio(i: number): Promise<string> {
    const hit = this.cache.get(i)
    if (hit) {
      return hit.url
    }
    const abort = new AbortController()
    const url = (async () => {
      const rsp = await fetch(this.urlValue, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({text: this.segments[i].text, speed: 1}),
        signal: abort.signal,
      })
      if (!rsp.ok) {
        throw new Error(`speech: ${rsp.status}`)
      }
      return URL.createObjectURL(await rsp.blob())
    })()
    url.catch(() => {
      if (this.cache.get(i)?.abort === abort) {
        this.cache.delete(i)
      }
    })
    this.cache.set(i, {url, abort})
    return url
  }

  evict(match: (k: number) => boolean) {
    for (const [k, p] of this.cache) {
      if (match(k)) {
        p.abort.abort()
        p.url.then((u) => URL.revokeObjectURL(u)).catch(() => {})
        this.cache.delete(k)
      }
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
      for (const chunk of this.chunk(text)) {
        res.push({el, text: chunk, para})
      }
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
      const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim()
      if (text.length < 2) {
        continue
      }
      for (const chunk of this.chunk(text)) {
        res.push({el, text: chunk, para})
      }
      para++
    }
    return res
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
    return out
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
      saved = {}
    }
    const res: Record<string, boolean> = {}
    for (const k of INTRO_OPTIONS) {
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
