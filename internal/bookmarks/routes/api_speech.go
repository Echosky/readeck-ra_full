// SPDX-FileCopyrightText: © 2026 Echosky (readeck ra_full and readeck ra_lite)
//
// SPDX-License-Identifier: AGPL-3.0-only

package routes

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	speechMaxBody     = 32 << 10
	speechMaxChars    = 4000
	speechMaxCaptions = 32 << 20
)

var speechClient = &http.Client{Timeout: 90 * time.Second}

type speechRequest struct {
	Text  string  `json:"text"`
	Speed float64 `json:"speed"`
	Words bool    `json:"words"`
}

// speechWord is a spoken word and its position in the audio, in seconds.
type speechWord struct {
	Word  string  `json:"w"`
	Start float64 `json:"s"`
	End   float64 `json:"e"`
}

// bookmarkSpeech converts a chunk of the bookmark's text to audio using the
// configured OpenAI-compatible speech endpoint.
//
// When the client asks for words and a captions endpoint is configured, the
// response is JSON: {"audio": <base64>, "type": <mime type>, "words": [...]}.
// Otherwise the audio is streamed back as is.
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

	params := map[string]any{
		"model":           cfg.Model,
		"input":           text,
		"voice":           cfg.Voice,
		"speed":           speed,
		"response_format": "mp3",
	}

	ctx, cancel := context.WithTimeout(r.Context(), speechClient.Timeout)
	defer cancel()

	if payload.Words && cfg.CaptionsURL != "" {
		err := speechWithCaptions(ctx, w, cfg.CaptionsURL, cfg.APIKey, params)
		if err == nil {
			return
		}
		if ctx.Err() != nil {
			return
		}
		// Fall back to plain audio; the client then highlights paragraphs only.
		server.Log(r).Warn("speech captions failed", slog.Any("err", err))
	}

	rsp, err := speechCall(ctx, cfg.URL, cfg.APIKey, params)
	if err != nil {
		if ctx.Err() == nil {
			server.Log(r).Error("speech request failed", slog.Any("err", err))
			server.Status(w, r, http.StatusBadGateway)
		}
		return
	}
	defer rsp.Body.Close() //nolint:errcheck

	ct := rsp.Header.Get("Content-Type")
	if !strings.HasPrefix(ct, "audio/") {
		ct = "audio/mpeg"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	io.Copy(w, rsp.Body) //nolint:errcheck
}

func speechWithCaptions(ctx context.Context, w http.ResponseWriter, url, key string, params map[string]any) error {
	params["stream"] = false
	defer delete(params, "stream")

	rsp, err := speechCall(ctx, url, key, params)
	if err != nil {
		return err
	}
	defer rsp.Body.Close() //nolint:errcheck

	var data struct {
		Audio      string `json:"audio"`
		Format     string `json:"audio_format"`
		Timestamps []struct {
			Word  string  `json:"word"`
			Start float64 `json:"start_time"`
			End   float64 `json:"end_time"`
		} `json:"timestamps"`
	}
	if err := json.NewDecoder(io.LimitReader(rsp.Body, speechMaxCaptions)).Decode(&data); err != nil {
		return err
	}
	if data.Audio == "" {
		return errors.New("no audio in captions response")
	}
	if !strings.HasPrefix(data.Format, "audio/") {
		data.Format = "audio/mpeg"
	}

	words := make([]speechWord, 0, len(data.Timestamps))
	for _, t := range data.Timestamps {
		words = append(words, speechWord{Word: t.Word, Start: t.Start, End: t.End})
	}

	out, err := json.Marshal(map[string]any{
		"audio": data.Audio,
		"type":  data.Format,
		"words": words,
	})
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	w.Write(out) //nolint:errcheck
	return nil
}

func speechCall(ctx context.Context, url, key string, params map[string]any) (*http.Response, error) {
	body, err := json.Marshal(params)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}

	rsp, err := speechClient.Do(req)
	if err != nil {
		return nil, err
	}
	if rsp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(rsp.Body, 512))
		rsp.Body.Close() //nolint:errcheck
		return nil, fmt.Errorf("speech endpoint returned %d: %s", rsp.StatusCode, msg)
	}
	return rsp, nil
}
