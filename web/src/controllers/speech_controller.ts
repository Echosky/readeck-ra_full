// SPDX-FileCopyrightText: © 2026 Readeck contributors
//
// SPDX-License-Identifier: AGPL-3.0-only

import {Controller} from "@hotwired/stimulus"
import {request} from "../lib/request"

const BLOCKS = "p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, dt, dd, pre"
const MAX_CHUNK = 3000
const SPEEDS = [1, 1.25, 1.5, 1.75, 2, 0.75]
const SPEED_KEY = "readeck.speech.speed"
const PREFETCH = 2

interface Segment {
  el: HTMLElement
  text: string
}

// Reads the article aloud, one paragraph at a time, highlighting the one
// being read. Audio is only fetched and played after an explicit user action.
export default class extends Controller<HTMLElement> {
  static override values = {
    url: String,
    root: String,
    title: String,
  }

  static override targets = ["launcher", "bar", "playIcon", "pauseIcon", "speed", "status"]
  static override classes = ["current", "hidden"]

  declare readonly urlValue: string
  declare readonly rootValue: string
  declare readonly titleValue: string
  declare readonly barTarget: HTMLElement
  declare readonly playIconTarget: HTMLElement
  declare readonly pauseIconTarget: HTMLElement
  declare readonly speedTarget: HTMLElement
  declare readonly statusTarget: HTMLElement
  declare readonly currentClass: string
  declare readonly hiddenClass: string

  declare audio: HTMLAudioElement | null
  declare segments: Segment[]
  declare idx: number
  declare cache: Map<number, Promise<string>>
  declare speed: number
  declare generation: number

  override connect() {
    this.audio = null
    this.segments = []
    this.idx = -1
    this.cache = new Map()
    this.generation = 0
    this.speed = parseFloat(localStorage.getItem(SPEED_KEY) || "1") || 1
    this.renderSpeed()
  }

  override disconnect() {
    this.close()
  }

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
    if (this.audio && this.idx < this.segments.length - 1) {
      this.playAt(this.idx + 1)
    }
  }

  prev() {
    if (this.audio && this.idx > 0) {
      this.playAt(this.idx - 1)
    }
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

  close() {
    this.generation++
    if (this.audio) {
      this.audio.pause()
      this.audio.removeAttribute("src")
      this.audio.load()
      this.audio = null
    }
    for (const p of this.cache.values()) {
      p.then((u) => URL.revokeObjectURL(u)).catch(() => {})
    }
    this.cache.clear()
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

  start() {
    this.segments = this.collect()
    if (this.segments.length == 0) {
      return
    }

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
    this.playAt(this.firstVisible())
  }

  async playAt(i: number) {
    if (!this.audio) {
      return
    }
    const gen = ++this.generation
    this.idx = i
    this.highlight(this.segments[i].el)
    this.status(`${i + 1} / ${this.segments.length}`)

    let src: string
    try {
      this.audio.pause()
      src = await this.fetchAudio(i)
    } catch {
      if (gen == this.generation) {
        this.status("Audio unavailable")
      }
      return
    }
    // A newer action (skip, stop) happened while this chunk was loading.
    if (gen != this.generation || !this.audio) {
      return
    }

    this.audio.src = src
    this.audio.playbackRate = this.speed
    this.audio.play().catch(() => this.setPlaying(false))

    for (let n = 1; n <= PREFETCH; n++) {
      if (i + n < this.segments.length) {
        this.fetchAudio(i + n).catch(() => {})
      }
    }
    // Free audio we have moved past.
    for (const [k, p] of this.cache) {
      if (k < i - 1) {
        p.then((u) => URL.revokeObjectURL(u)).catch(() => {})
        this.cache.delete(k)
      }
    }
  }

  fetchAudio(i: number): Promise<string> {
    let p = this.cache.get(i)
    if (p) {
      return p
    }
    p = (async () => {
      const rsp = await request(this.urlValue, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({text: this.segments[i].text, speed: 1}),
      })
      if (!rsp.ok) {
        throw new Error(`speech: ${rsp.status}`)
      }
      return URL.createObjectURL(await rsp.blob())
    })()
    p.catch(() => this.cache.delete(i))
    this.cache.set(i, p)
    return p
  }

  collect(): Segment[] {
    const root = document.querySelector(this.rootValue)
    if (!root) {
      return []
    }
    const res: Segment[] = []
    for (const el of root.querySelectorAll<HTMLElement>(BLOCKS)) {
      // Keep the innermost block only, so nested lists or quotes are read once.
      if (el.querySelector(BLOCKS) || el.closest("[hidden]")) {
        continue
      }
      const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim()
      if (text.length < 2) {
        continue
      }
      for (const chunk of this.split(text)) {
        res.push({el, text: chunk})
      }
    }
    return res
  }

  split(text: string): string[] {
    if (text.length <= MAX_CHUNK) {
      return [text]
    }
    const out: string[] = []
    let cur = ""
    for (const s of text.match(/[^.!?]+[.!?]+["')\]]*\s*|.+$/g) || [text]) {
      if (cur.length + s.length > MAX_CHUNK && cur) {
        out.push(cur.trim())
        cur = ""
      }
      cur += s
      while (cur.length > MAX_CHUNK) {
        out.push(cur.slice(0, MAX_CHUNK))
        cur = cur.slice(MAX_CHUNK)
      }
    }
    if (cur.trim()) {
      out.push(cur.trim())
    }
    return out
  }

  firstVisible(): number {
    const top = window.innerHeight * 0.15
    const i = this.segments.findIndex((s) => s.el.getBoundingClientRect().bottom > top)
    return i < 0 ? 0 : i
  }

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
      artist: "Readeck",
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
