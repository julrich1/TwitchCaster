package endpoints

import (
	"encoding/json"
	"log"
	"net/http"
	"strconv"
	"strings"

	"twitch-caster/cast"
	"twitch-caster/models"
)

// Volume handles /gui/volume/{deviceID}. GET reads the device's volume; POST
// changes it by a "delta" form value in percentage points. Both answer with the
// resulting cast.Volume as JSON.
func (t *TwitchEndpoint) Volume(w http.ResponseWriter, r *http.Request) {
	device, ok := findDevice(t.chromecasts, strings.TrimPrefix(r.URL.Path, "/gui/volume/"))
	if !ok {
		http.Error(w, "unknown device", http.StatusNotFound)
		return
	}

	var vol cast.Volume
	var err error
	switch r.Method {
	case http.MethodGet:
		vol, err = cast.GetVolume(device.CastName)
	case http.MethodPost:
		delta, convErr := strconv.Atoi(r.FormValue("delta"))
		if convErr != nil || delta < -100 || delta > 100 {
			http.Error(w, "delta must be between -100 and 100", http.StatusBadRequest)
			return
		}
		vol, err = cast.AdjustVolume(device.CastName, delta)
	default:
		w.Header().Set("Allow", "GET, POST")
		http.Error(w, "GET or POST only", http.StatusMethodNotAllowed)
		return
	}
	if err != nil {
		log.Printf("[%s] volume %s failed: %v", device.ID(), r.Method, err)
		http.Error(w, "device did not answer", http.StatusBadGateway)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(vol)
}

func findDevice(devices []models.Chromecast, deviceID string) (models.Chromecast, bool) {
	for _, d := range devices {
		if d.ID() == deviceID {
			return d, true
		}
	}
	return models.Chromecast{}, false
}
