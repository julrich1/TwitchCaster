package models

import "strings"

// Configuration object read from JSON
type Configuration struct {
	Settings    Settings     `json:"settings"`
	Chromecasts []Chromecast `json:"chromecasts"`
}

// Settings required to run the application
type Settings struct {
	UserID         string `json:"userId"`
	TwitchClientID string `json:"twitchClientId"`
	TwitchSecret   string `json:"twitchSecret"`
	AdminPassword  string `json:"adminPassword"`
	BaseURL        string `json:"baseURL"`
	ChannelListURL string `json:"channelListURL"`
	CastURL        string `json:"castURL"`
	Port           int    `json:"port"`
}

// Chromecast objects that are cast targets
type Chromecast struct {
	Name string `json:"name"`
	// CastName is the device's name in the Google Home app, used to find its
	// current address on the network.
	CastName      string `json:"castName"`
	QualityMax    string `json:"qualityMax"`
	ReceiverAppID string `json:"receiverAppId,omitempty"`
}

// ID identifies the device in URLs, logs and saved settings: Name reduced to
// lowercase letters and digits, e.g. "Living Room" → "livingroom".
func (c Chromecast) ID() string {
	return strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			return r
		}
		return -1
	}, strings.ToLower(c.Name))
}
