// SPDX-FileCopyrightText: © 2026 Readeck contributors
//
// SPDX-License-Identifier: AGPL-3.0-only

package routes

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"codeberg.org/readeck/readeck/configs"
	"codeberg.org/readeck/readeck/internal/server"
)

const (
	speechMaxBody  = 32 << 10
	speechMaxChars = 4000
)

var speechClient = &http.Client{Timeout: 90 * time.Second}

type speechRequest struct {
	Text  string  `json:"text"`
	Speed float64 `json:"speed"`
}

// bookmarkSpeech converts a chunk of the bookmark's text to audio using the
// configured OpenAI-compatible speech endpoint and streams the result back.
func (api *apiRouter) bookmarkSpeech(w http.ResponseWriter, r *http.Request) {
	cfg := configs.Config.Speech
	if cfg.URL == "" {
		server.Status(w, r, http.StatusNotFound)
		return
	}

	var payload speechRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, speechMaxBody)).Decode(&payload); err != nil {
		server.Status(w, r, http.StatusBadRequest)
		return
	}
	text := strings.TrimSpace(payload.Text)
	if text == "" || utf8.RuneCountInString(text) > speechMaxChars {
		server.Status(w, r, http.StatusBadRequest)
		return
	}
	speed := payload.Speed
	if speed < 0.5 || speed > 2.5 {
		speed = 1
	}

	body, _ := json.Marshal(map[string]any{
		"model":           cfg.Model,
		"input":           text,
		"voice":           cfg.Voice,
		"speed":           speed,
		"response_format": "mp3",
	})

	ctx, cancel := context.WithTimeout(r.Context(), speechClient.Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.URL, bytes.NewReader(body))
	if err != nil {
		server.Err(w, r, err)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if cfg.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
	}

	rsp, err := speechClient.Do(req)
	if err != nil {
		server.Log(r).Error("speech request failed", slog.Any("err", err))
		server.Status(w, r, http.StatusBadGateway)
		return
	}
	defer rsp.Body.Close() //nolint:errcheck

	if rsp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(rsp.Body, 512))
		server.Log(r).Error("speech endpoint error",
			slog.Int("status", rsp.StatusCode), slog.String("body", string(msg)))
		server.Status(w, r, http.StatusBadGateway)
		return
	}

	ct := rsp.Header.Get("Content-Type")
	if !strings.HasPrefix(ct, "audio/") {
		ct = "audio/mpeg"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	io.Copy(w, rsp.Body) //nolint:errcheck
}
