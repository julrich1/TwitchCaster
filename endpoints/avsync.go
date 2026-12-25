package endpoints

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"twitch-caster/models"
)

const (
	avSyncFileName   = "av-sync.json"
	maxAudioOffsetMs = 1000
)

// Per-device audio offsets in milliseconds, keyed by device ID. Positive
// plays audio later, negative plays it earlier. The receiver applies them by
// shifting fragment timestamps (see shiftFragment in static/receiver.html).
var (
	avSyncMu     sync.Mutex
	audioOffsets = make(map[string]int)
)

// avSyncPath puts the file next to the executable, like configuration.json.
func avSyncPath() (string, error) {
	ex, err := os.Executable()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(ex), avSyncFileName), nil
}

// LoadAudioOffsets restores saved offsets at startup. A missing file just means
// nothing has been adjusted yet.
func LoadAudioOffsets() {
	path, err := avSyncPath()
	if err != nil {
		log.Printf("[av-sync] cannot locate %s: %v", avSyncFileName, err)
		return
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	saved := make(map[string]int)
	if err == nil {
		err = json.Unmarshal(data, &saved)
	}
	if err != nil {
		log.Printf("[av-sync] cannot load %s: %v", path, err)
		return
	}
	avSyncMu.Lock()
	defer avSyncMu.Unlock()
	for deviceID, ms := range saved {
		audioOffsets[deviceID] = max(-maxAudioOffsetMs, min(maxAudioOffsetMs, ms))
	}
}

func audioOffset(deviceID string) int {
	avSyncMu.Lock()
	defer avSyncMu.Unlock()
	return audioOffsets[deviceID]
}

// setAudioOffset stores the offset and returns the previous one. The in-memory
// value applies even if saving fails; the error only means it won't survive a
// restart.
func setAudioOffset(deviceID string, ms int) (previous int, err error) {
	avSyncMu.Lock()
	defer avSyncMu.Unlock()
	previous = audioOffsets[deviceID]
	audioOffsets[deviceID] = ms

	path, err := avSyncPath()
	if err != nil {
		return previous, err
	}
	data, err := json.MarshalIndent(audioOffsets, "", "  ")
	if err != nil {
		return previous, err
	}
	// Write-then-rename so a crash can't leave a half-written file.
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		return previous, err
	}
	return previous, os.Rename(tmp, path)
}

// SetAudioOffset handles POST /gui/av-sync/{deviceID} with an "ms" form value.
// A change bumps the stream Seq so a playing receiver rebuilds with it.
func (t *TwitchEndpoint) SetAudioOffset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	deviceID := strings.TrimPrefix(r.URL.Path, "/gui/av-sync/")
	if !knownDevice(t.chromecasts, deviceID) {
		http.Error(w, "unknown device", http.StatusNotFound)
		return
	}
	ms, err := strconv.Atoi(r.FormValue("ms"))
	if err != nil || ms < -maxAudioOffsetMs || ms > maxAudioOffsetMs {
		http.Error(w, fmt.Sprintf("ms must be between -%d and %d", maxAudioOffsetMs, maxAudioOffsetMs), http.StatusBadRequest)
		return
	}

	previous, err := setAudioOffset(deviceID, ms)
	if err != nil {
		log.Printf("[%s] audio offset not saved, will reset on restart: %v", deviceID, err)
	}
	if previous != ms {
		log.Printf("[%s] audio offset %+dms → %+dms", deviceID, previous, ms)
		forcePlayerRebuild(deviceID)
	}
	w.WriteHeader(http.StatusNoContent)
}

func knownDevice(devices []models.Chromecast, deviceID string) bool {
	for _, d := range devices {
		if d.ID() == deviceID {
			return true
		}
	}
	return false
}
