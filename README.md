# readeck ra_full (unofficial)

This repository is **readeck ra_full**: read-aloud with [Kokoro](https://github.com/remsky/Kokoro-FastAPI)'s natural voices and exact word highlighting. For a Raspberry Pi or other small machine, use its sibling [readeck ra_lite](https://github.com/Echosky/readeck-ra_lite).

Get started: [`deploy/full/compose.yaml`](deploy/full/compose.yaml) (image `ghcr.io/echosky/readeck-ra_full`).

> [!IMPORTANT]
> **This is not the official Readeck.** readeck ra_full and readeck ra_lite are unofficial
> builds of [Readeck](https://codeberg.org/readeck/readeck) 0.23.6 that add read-aloud. They are
> not made, endorsed or supported by the Readeck project. Please report problems with them here,
> not to Readeck. For the official app, see [readeck.org](https://readeck.org/).

## readeck ra_lite and readeck ra_full: Readeck with read-aloud

Articles get a Listen button. It reads the title, subtitle, site, author, date and reading time
(each optional), then the article. It highlights the paragraph and the word being spoken, and has
paragraph skip and speed control. The two builds share the same code and differ in the voice:

| | [**readeck ra_lite**](https://github.com/Echosky/readeck-ra_lite) | [**readeck ra_full**](https://github.com/Echosky/readeck-ra_full) |
|---|---|---|
| Image | `ghcr.io/echosky/readeck-ra_lite` | `ghcr.io/echosky/readeck-ra_full` |
| Voice | [Piper](https://github.com/OHF-Voice/piper1-gpl), built in | [Kokoro](https://github.com/remsky/Kokoro-FastAPI), separate container |
| Sound | clear but more robotic | natural |
| Runs on | Raspberry Pi 4/5 or any small machine (~350 MB RAM) | a desktop-class CPU (~2 GB RAM) or a GPU |
| Word highlight | estimated from the audio | exact word timings |
| Setup | [`deploy/lite/compose.yaml`](deploy/lite/compose.yaml) | [`deploy/full/compose.yaml`](deploy/full/compose.yaml) |

Both images are for `amd64` and `arm64`. Run either with `docker compose up -d` in its folder,
then open `http://<host>:8000`.

Speech settings (environment variables, or a `[speech]` section in `config.toml`). The images set
these for you:

| Variable | Purpose |
|---|---|
| `READECK_SPEECH_URL` | OpenAI-compatible speech endpoint; read-aloud is hidden when empty |
| `READECK_SPEECH_CAPTIONS_URL` | optional word-timing endpoint (Kokoro's `/dev/captioned_speech`) |
| `READECK_SPEECH_MODEL` | model name sent to the endpoint |
| `READECK_SPEECH_VOICE` | voice name (`af_heart` for Kokoro; a Piper voice such as `en_US-lessac-medium`) |
| `READECK_SPEECH_API_KEY` | sent as a Bearer token if set |

Build locally: `docker build -f deploy/Containerfile --target lite -t readeck-ra_lite .` (or
`--target full`).

### Changes from Readeck

Readeck is © Olivier Meunier and contributors, licensed under the
[AGPL-3.0](LICENSE); these builds are under the same license. Modified by Echosky, December 2026,
on top of Readeck 0.23.6 (the full history is in this repository's commits):

- New: `internal/bookmarks/routes/api_speech.go`, `internal/bookmarks/routes/x-speech.templ`,
  `web/src/controllers/speech_controller.ts`, `deploy/` and `.github/workflows/image.yml`.
- Changed: `configs/configs.go` (speech and build-name settings), `internal/bookmarks/routes/http.go`
  (speech route), `internal/bookmarks/routes/x-bookmark.templ` (Listen button),
  `internal/docs/x-about.templ`, `internal/docs/x-base.templ`, `internal/docs/http.go`
  (name this build and link its source), `components/layout.templ`,
  `internal/server/manifest.go`, `internal/dashboard/x-dashboard.templ`,
  `internal/videoplayer/x-player.templ` (show this build's name instead of "Readeck"),
  `internal/server/security.go` (allows audio from `blob:` URLs), `web/media/icons.json`,
  `web/ui/styles/bookmark.scss` and this README.

The original README follows.

---

# Readeck

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
<a rel="me" href="https://mastodon.online/@readeck"><img src="https://img.shields.io/badge/%40readeck-blue?logo=mastodon&logoColor=%23fff&color=%236364ff" alt="Follow on Mastodon" /></a>

Readeck is a simple web application that lets you save the
precious readable content of web pages you like and want to keep
forever. \
See it as a bookmark manager and a read later tool.


![Readeck Bookmark List](./screenshots/bookmark-list.webp)

## Contents

- [AI Policy](#ai-policy)
- [Features](#features)
- [Installation](#how-to-test-or-install)
- [FAQ](#faq)
- [Under the hood](#under-the-hood)
- [License](#license)

## AI Policy

AI is not welcome on this project. AI-made contributions will be ignored. Low effort security reports *will* be reviewed and, should they be valid, result in a fix without attribution.

## Features

### 🔖 Bookmarks

Like a page you're reading? Paste the link in Readeck and you're done!

### 📸 Articles, pictures and videos

Readeck saves the readable content of web pages for you to read later. It also detects when a page is an image or a video and adapts its process accordingly.

### ⭐ Labels, favorites, archives

Move bookmarks to archives or favorites and add as many labels as you want.

### 🖍️ Highlights

Highlight and annotate the important content of your bookmarks to easily find it later.

### 🗃️ Collections

If you need a dedicated section with all your bookmarks from the past 2 weeks labeled with "cat", Readeck lets you save this search query into a collection so you can access it later.

### 📱 Smartphone applications

Synchronize your bookmark collection on your phone with the [dedicated applications](https://readeck.org/en/apps).

### 🧩 Browser Extension

Want to keep something for later while browsing? No need to copy and paste a link. Install the browser extension and save bookmarks in one click!

- [For Mozilla Firefox](https://addons.mozilla.org/en-US/firefox/addon/readeck/)
- [For Google Chrome](https://chromewebstore.google.com/detail/readeck/jnmcpmfimecibicbojhopfkcbmkafhee)
- [More Information and Source Code](https://codeberg.org/readeck/browser-extension)

### 📖 E-Book export

What's better than reading your collected articles on your e-reader? You can export any article to an e-book file (EPUB). You can even export a collection to a single book!

On top of that, you can directly access Readeck's catalog and collections from your e-reader if it supports OPDS.

### 🔎 Full text search

Whether you need to find a vague piece of text from an article, or all the articles with a specific label or from a specific website, we've got you covered!

### 🚀 Fast!

Readeck is a modern take on so-called boring, but proven, technology pieces. It guarantees very quick response times and a smooth user experience.

### 🔒 Built for your privacy and long term archival

Will this article you like be online next year? In 10 year? Maybe not; maybe it's all gone, text and images. For this reason, and for your privacy, text and images are all stored in your Readeck instance the moment you save a link.

With the exception of videos, not a single request is made from your browser to an external website.

## How to test or install

Done reading this promotional content? Good! Want to try Readeck on your laptop or a server? Even better!

### Container

To install or test Readeck with Docker or Podman, simply run the image:

```shell
docker run --rm -ti -p 8000:8000 -v readeck-data:/readeck codeberg.org/readeck/readeck:latest
```

You'll find all the container images there: \
[https://codeberg.org/readeck/-/packages/container/readeck/latest](https://codeberg.org/readeck/-/packages/container/readeck/latest)

### Binary file installation

Readeck is distributed as a single binary file. Using it is almost as easy as a container.

- Create a new directory
  ```shell
  mkdir -p readeck-install
  cd readeck-install
  ```
- Download the file matching your system from the [last release](https://codeberg.org/readeck/readeck/releases)

- Make this file executable
- Launch Readeck with the `serve` argument, for example:
  ```shell
  ./readeck-0.9.1-linux-amd64 serve
  ```

### First time launch

Once Readeck has started, it is accessible at: \
**[http://localhost:8000/](http://localhost:8000/)**

### Installation from source code

Installing from source can be useful to try out unreleased Readeck versions, or to set up a development environment for contributing code. For more information, see the [development documentation](https://readeck.org/en/docs/dev).

### Build your own container image

If you'd like to build your own container image so you can get the most recent changes and/or help with testing, we provide a simple procedure.

Clone this repository and run the following command:

```shell
docker build -t readeck -f tools/Containerfile .
```

### Installation for production

If you already know how to deploy containers on a server, installing Readeck for production should be quite straightforward. As for deploying to Linux servers with systemd and a reverse proxy, see the [deployment guide](https://readeck.org/en/docs/deploy).

## FAQ

Please refer to the [FAQ on readeck.org](https://readeck.org/en/docs/faq).

## Under the hood

Readeck was born out of frustration (and COVID lock-downs) from the tools that don't save everything related to the saved content, primarily images.
This key principle guided every step of Readeck development.

### The ZIP file

Every bookmark is stored in a single, immutable, ZIP file. Parts of this file (HTML content, images, etc.) are directly served by the application or converted to a web page or an e-book when needed.

### A simple database

Readeck has a very simple database schema with a few tables (and a bit of clever JSON fields here and there). The recommended database engine is SQLite for most installations.

### A simple stack

Unlike many modern web applications, Readeck is not a single page application built on top of an API with impossible to install dependencies and a mess of background processes.

Readeck is written in [Go](https://go.dev/) and all its content is rendered server side with some interactivity brought by [Stimulus](https://stimulus.hotwired.dev/) and [Turbo](https://turbo.hotwired.dev/).

This has proven to be a great combination when performance really matters.

### Contributing

Readeck's simple stack means that the barrier to entry is relatively low when it comes to contributing to the Readeck project. Contributions are welcome by filing issues, participating in community discussions, submitting translations, and proposing changes to the source code. For more information, see the [documentation on contributing](https://readeck.org/en/contribute).

## License

Readeck is distributed under the terms of the [GNU Affero General Public License v3.0](https://www.gnu.org/licenses/agpl-3.0.html). Here's a short summary of the license conditions:

- Permissions
  - **Commercial use** \
     The licensed material and derivatives may be used for commercial purposes.
  - **Distribution** \
     The licensed material may be distributed.
  - **Modification** \
     The licensed material may be modified.
  - **Patent use** \
     This license provides an express grant of patent rights from contributors.
  - **Private use** \
     The licensed material may be used and modified in private.
- Conditions
  - **Disclose source** \
    Source code must be made available when the licensed material is distributed.
  - **License and copyright notice** \
    A copy of the license and copyright notice must be included with the licensed material.
  - **Network use is distribution** \
    Users who interact with the licensed material via network are given the right to receive a copy of the source code.
  - **Same license** \
    Modifications must be released under the same license when distributing the licensed material. In some cases a similar or related license may be used.
  - **State changes** \
    Changes made to the licensed material must be documented.
- Limitations
  - **Liability** \
    This license includes a limitation of liability.
  - **Warranty** \
    This license explicitly states that it does NOT provide any warranty.
