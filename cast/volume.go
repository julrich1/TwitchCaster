package cast

import (
	"encoding/json"
	"fmt"
	"math"
	"time"
)

const volumeReplyTimeout = 5 * time.Second

// Volume is a device's own volume, as opposed to that of the stream it plays.
type Volume struct {
	Level int  `json:"level"` // percent
	Muted bool `json:"muted"`
	// Adjustable is false when the device leaves volume to the TV or soundbar
	// ("fixed" in Cast terms) and so can't change it for us.
	Adjustable bool `json:"adjustable"`
}

type deviceVolume struct {
	ControlType string  `json:"controlType"`
	Level       float64 `json:"level"`
	Muted       bool    `json:"muted"`
}

func (v deviceVolume) public() Volume {
	return Volume{
		Level:      int(math.Round(v.Level * 100)),
		Muted:      v.Muted,
		Adjustable: v.ControlType != "" && v.ControlType != "fixed",
	}
}

// GetVolume reads the current volume of the device named castName. It doesn't
// disturb whatever is playing.
func GetVolume(castName string) (Volume, error) {
	d, vol, err := openVolume(castName)
	if err != nil {
		return Volume{}, err
	}
	d.conn.Close()
	return vol, nil
}

// AdjustVolume changes the volume by delta percentage points from wherever it
// is now, so a change made with the TV's own remote is never undone. Turning it
// up also unmutes. If the volume isn't adjustable it is returned unchanged.
func AdjustVolume(castName string, delta int) (Volume, error) {
	d, vol, err := openVolume(castName)
	if err != nil {
		return Volume{}, err
	}
	defer d.conn.Close()
	if !vol.Adjustable {
		return vol, nil
	}

	level := max(0, min(100, vol.Level+delta))
	unmute := vol.Muted && delta > 0
	vol, err = d.receiverRequest(2, fmt.Sprintf(
		`{"type":"SET_VOLUME","requestId":2,"volume":{"level":%.2f}}`, float64(level)/100))
	if err == nil && unmute {
		vol, err = d.receiverRequest(3, `{"type":"SET_VOLUME","requestId":3,"volume":{"muted":false}}`)
	}
	return vol, err
}

func openVolume(castName string) (*device, Volume, error) {
	d, err := dialDevice(castName)
	if err != nil {
		return nil, Volume{}, err
	}
	err = d.send(senderID, receiverID, nsConn, `{"type":"CONNECT"}`)
	var vol Volume
	if err == nil {
		vol, err = d.receiverRequest(1, `{"type":"GET_STATUS","requestId":1}`)
	}
	if err != nil {
		d.conn.Close()
		return nil, Volume{}, err
	}
	return d, vol, nil
}

// receiverRequest sends payload to the platform receiver and returns the volume
// from the status that answers it. Unsolicited statuses are skipped, since they
// can predate the request.
func (d *device) receiverRequest(requestID int, payload string) (Volume, error) {
	d.conn.SetDeadline(time.Now().Add(volumeReplyTimeout))
	if err := d.send(senderID, receiverID, nsReceiver, payload); err != nil {
		return Volume{}, err
	}
	for {
		msg, err := readMessage(d.conn)
		if err != nil {
			return Volume{}, fmt.Errorf("read: %w", err)
		}
		if msg.namespace != nsReceiver {
			continue
		}
		var status receiverStatusMsg
		if json.Unmarshal([]byte(msg.payload), &status) != nil || status.RequestID != requestID {
			continue
		}
		if status.Type != "RECEIVER_STATUS" {
			return Volume{}, fmt.Errorf("unexpected reply: %s", msg.payload)
		}
		return status.Status.Volume.public(), nil
	}
}
