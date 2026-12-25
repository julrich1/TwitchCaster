package cast

import (
	"crypto/tls"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"sync"
	"time"
)

const (
	defaultAppID = "CC1AD845"

	nsConn      = "urn:x-cast:com.google.cast.tp.connection"
	nsReceiver  = "urn:x-cast:com.google.cast.receiver"
	nsMedia     = "urn:x-cast:com.google.cast.media"
	nsHeartbeat = "urn:x-cast:com.google.cast.tp.heartbeat"

	senderID   = "sender-0"
	receiverID = "receiver-0"
)

type device struct {
	conn *tls.Conn
	mu   sync.Mutex
}

// dialDevice connects to the device's last known address, and only if that
// fails asks the network where the device is now.
func dialDevice(castName string) (*device, error) {
	if addr, _, ok := lookup(castName); ok {
		d, err := dialAddr(addr, cachedDialTimeout)
		if err == nil {
			return d, nil
		}
		log.Printf("[discovery] %s: %v, looking for it again", castName, err)
	}
	addr, err := rediscover(castName)
	if err != nil {
		return nil, err
	}
	return dialAddr(addr, freshDialTimeout)
}

func dialAddr(addr string, timeout time.Duration) (*device, error) {
	conn, err := tls.DialWithDialer(
		&net.Dialer{Timeout: timeout},
		"tcp",
		addr,
		&tls.Config{InsecureSkipVerify: true},
	)
	if err != nil {
		return nil, fmt.Errorf("connect to %s: %w", addr, err)
	}
	return &device{conn: conn}, nil
}

func (d *device) send(sourceID, destID, namespace, payload string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	return writeMessage(d.conn, castMessage{
		sourceID:  sourceID,
		destID:    destID,
		namespace: namespace,
		payload:   payload,
	})
}

// Session holds an active connection to a Cast device with a launched app
// ready to receive a LOAD command.
type Session struct {
	dev         *device
	transportID string
	SessionID   string
}

// Close closes the underlying connection without sending a LOAD command.
func (s *Session) Close() {
	s.dev.conn.Close()
}

// LaunchApp connects to the Chromecast named castName, launches appID, and waits
// until the app reports ready. Call Load on the returned Session to begin
// playback, or Close to abandon without loading media.
func LaunchApp(castName, appID string) (*Session, error) {
	if appID == "" {
		appID = defaultAppID
	}

	d, err := dialDevice(castName)
	if err != nil {
		return nil, err
	}

	if err := d.send(senderID, receiverID, nsConn, `{"type":"CONNECT"}`); err != nil {
		d.conn.Close()
		return nil, fmt.Errorf("CONNECT: %w", err)
	}

	// Stop any backgrounded session so the next LAUNCH brings the app to the
	// foreground rather than reusing the existing session invisibly.
	stop, _ := json.Marshal(launchMsg{Type: "STOP", RequestID: 1})
	d.send(senderID, receiverID, nsReceiver, string(stop))
	time.Sleep(300 * time.Millisecond)

	launch, _ := json.Marshal(launchMsg{Type: "LAUNCH", RequestID: 2, AppID: appID})
	if err := d.send(senderID, receiverID, nsReceiver, string(launch)); err != nil {
		d.conn.Close()
		return nil, fmt.Errorf("LAUNCH: %w", err)
	}

	transportID, sessionID, err := d.waitForApp(appID, 60*time.Second)
	if err != nil {
		d.conn.Close()
		return nil, fmt.Errorf("waiting for %s to launch: %w", appID, err)
	}

	return &Session{dev: d, transportID: transportID, SessionID: sessionID}, nil
}

// Load sends a LOAD command and closes the connection. Playback continues on
// the Cast device after the connection is closed. If meta is non-nil its
// title/game are embedded in the media metadata so the CAF seek bar displays
// them; the login is passed via customData for receiver-side polling.
func (s *Session) Load(url, contentType, streamType string, meta *MediaMeta) error {
	defer s.dev.conn.Close()

	if err := s.dev.send(senderID, s.transportID, nsConn, `{"type":"CONNECT"}`); err != nil {
		return fmt.Errorf("CONNECT transport: %w", err)
	}

	item := mediaItem{
		ContentID:   url,
		ContentType: contentType,
		StreamType:  streamType,
	}
	if meta != nil {
		item.Metadata = &mediaMetadata{MetadataType: 0, Title: meta.Title, Subtitle: meta.Game}
		item.CustomData = &mediaCustomData{Login: meta.Login, Resolution: meta.Resolution, FPS: meta.FPS, ViewerCount: meta.ViewerCount}
	}

	load, _ := json.Marshal(loadMsg{
		Type:      "LOAD",
		RequestID: 2,
		Autoplay:  true,
		Media:     item,
	})
	if err := s.dev.send(senderID, s.transportID, nsMedia, string(load)); err != nil {
		return fmt.Errorf("LOAD: %w", err)
	}

	return nil
}

// loadMedia connects to the Chromecast named castName, launches appID, and sends
// a LOAD command for the given URL. The connection is closed once the LOAD is
// sent, which does not interrupt playback on the receiver.
func loadMedia(castName, appID, url, contentType, streamType string, meta *MediaMeta) error {
	session, err := LaunchApp(castName, appID)
	if err != nil {
		return err
	}
	return session.Load(url, contentType, streamType, meta)
}

// waitForApp reads messages until RECEIVER_STATUS shows appID running, then
// returns its transportId. PING messages are answered with PONG inline.
// GET_STATUS is polled every 5s because the Chromecast does not always send
// unsolicited RECEIVER_STATUS updates while a custom receiver is loading.
func (d *device) waitForApp(appID string, timeout time.Duration) (transportID, sessionID string, err error) {
	d.conn.SetReadDeadline(time.Now().Add(timeout))

	done := make(chan struct{})
	defer close(done)
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		reqID := 10
		for {
			select {
			case <-ticker.C:
				d.send(senderID, receiverID, nsReceiver,
					fmt.Sprintf(`{"type":"GET_STATUS","requestId":%d}`, reqID))
				reqID++
			case <-done:
				return
			}
		}
	}()

	for {
		var msg castMessage
		msg, err = readMessage(d.conn)
		if err != nil {
			return "", "", fmt.Errorf("read: %w", err)
		}

		if msg.namespace == nsHeartbeat {
			var t msgType
			if json.Unmarshal([]byte(msg.payload), &t) == nil && t.Type == "PING" {
				// Send PONG without holding the read path.
				go d.send(senderID, receiverID, nsHeartbeat, `{"type":"PONG"}`)
			}
			continue
		}

		if msg.namespace != nsReceiver {
			continue
		}

		var t msgType
		if json.Unmarshal([]byte(msg.payload), &t) == nil && t.Type == "LAUNCH_ERROR" {
			return "", "", fmt.Errorf("LAUNCH_ERROR from Chromecast: %s", msg.payload)
		}

		var status receiverStatusMsg
		if err = json.Unmarshal([]byte(msg.payload), &status); err != nil || status.Type != "RECEIVER_STATUS" {
			continue
		}

		for _, app := range status.Status.Applications {
			if app.AppID == appID && app.TransportID != "" {
				return app.TransportID, app.SessionID, nil
			}
		}
	}
}
