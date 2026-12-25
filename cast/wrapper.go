package cast

import "log"

// URL casts a remote URL to a Chromecast device. Pass streamType "LIVE" for
// live HLS streams and "BUFFERED" for progressive/VOD content.
// appID selects the Cast receiver application; empty string uses the Default
// Media Receiver (CC1AD845). meta is optional stream metadata for the seek bar.
func URL(url string, castName string, contentType string, streamType string, appID string, meta *MediaMeta) error {
	if err := loadMedia(castName, appID, url, contentType, streamType, meta); err != nil {
		log.Printf("[%s] Cast failed: %v", castName, err)
		return err
	}
	return nil
}
