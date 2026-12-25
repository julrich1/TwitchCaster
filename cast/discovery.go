package cast

import (
	"fmt"
	"log"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// Cast devices announce themselves over mDNS. We listen continuously and keep
// the latest address of each in memory, so casting never waits on a lookup and
// a device that comes back on a new IP is picked up when it announces itself.
const (
	castService   = "_googlecast._tcp.local."
	queryInterval = time.Minute

	cachedDialTimeout = 3 * time.Second
	freshDialTimeout  = 10 * time.Second
	rediscoverTimeout = 3 * time.Second
)

var mdnsGroup = &net.UDPAddr{IP: net.IPv4(224, 0, 0, 251), Port: 5353}

// castInstance is one advertised device. The host's IP is stored separately
// because it can arrive in a different packet.
type castInstance struct {
	name string // friendly name from the Google Home app
	host string
	port uint16
	seen time.Time
}

type hostAddr struct {
	ip   netip.Addr
	seen time.Time
}

var (
	discoveryMu   sync.Mutex
	discoveryConn *net.UDPConn
	instances     = make(map[string]*castInstance) // keyed by mDNS instance name
	hosts         = make(map[string]hostAddr)      // keyed by mDNS host name
	announced     = make(map[string]string)        // last logged address by friendly name
)

// StartDiscovery begins tracking Cast devices in the background.
func StartDiscovery() {
	go func() {
		for {
			err := listen()
			log.Printf("[discovery] %v, retrying in 5s", err)
			time.Sleep(5 * time.Second)
		}
	}()
	go func() {
		for {
			time.Sleep(queryInterval)
			sendQuery()
		}
	}()
}

func listen() error {
	conn, err := net.ListenMulticastUDP("udp4", nil, mdnsGroup)
	if err != nil {
		return fmt.Errorf("mDNS listen: %w", err)
	}
	discoveryMu.Lock()
	discoveryConn = conn
	discoveryMu.Unlock()
	defer func() {
		discoveryMu.Lock()
		discoveryConn = nil
		discoveryMu.Unlock()
		conn.Close()
	}()

	sendQuery()
	buf := make([]byte, 9000)
	for {
		n, _, err := conn.ReadFromUDP(buf)
		if err != nil {
			return fmt.Errorf("mDNS read: %w", err)
		}
		recordAnnouncement(buf[:n])
	}
}

func sendQuery() {
	discoveryMu.Lock()
	conn := discoveryConn
	discoveryMu.Unlock()
	if conn == nil {
		return
	}
	query := dnsmessage.Message{Questions: []dnsmessage.Question{{
		Name:  dnsmessage.MustNewName(castService),
		Type:  dnsmessage.TypePTR,
		Class: dnsmessage.ClassINET,
	}}}
	packet, err := query.Pack()
	if err == nil {
		_, err = conn.WriteToUDP(packet, mdnsGroup)
	}
	if err != nil {
		log.Printf("[discovery] query failed: %v", err)
	}
}

func recordAnnouncement(packet []byte) {
	var msg dnsmessage.Message
	if msg.Unpack(packet) != nil || !msg.Header.Response {
		return
	}
	now := time.Now()

	discoveryMu.Lock()
	defer discoveryMu.Unlock()
	for _, r := range slices.Concat(msg.Answers, msg.Additionals) {
		if r.Header.TTL == 0 {
			continue // device signing off
		}
		name := strings.ToLower(r.Header.Name.String())
		switch body := r.Body.(type) {
		case *dnsmessage.AResource:
			hosts[name] = hostAddr{ip: netip.AddrFrom4(body.A), seen: now}
		case *dnsmessage.SRVResource:
			if strings.HasSuffix(name, "."+castService) {
				inst := instanceFor(name)
				inst.host = strings.ToLower(body.Target.String())
				inst.port = body.Port
				inst.seen = now
			}
		case *dnsmessage.TXTResource:
			if strings.HasSuffix(name, "."+castService) {
				for _, field := range body.TXT {
					if fn, ok := strings.CutPrefix(field, "fn="); ok {
						inst := instanceFor(name)
						inst.name = fn
						inst.seen = now
					}
				}
			}
		}
	}

	for _, inst := range instances {
		addr, _, ok := inst.address()
		if ok && inst.seen.Equal(now) && announced[inst.name] != addr {
			log.Printf("[discovery] %s is at %s", inst.name, addr)
			announced[inst.name] = addr
		}
	}
}

// instanceFor must be called with discoveryMu held.
func instanceFor(name string) *castInstance {
	inst, ok := instances[name]
	if !ok {
		inst = &castInstance{}
		instances[name] = inst
	}
	return inst
}

// address must be called with discoveryMu held. seen is when the IP itself was
// last confirmed.
func (i *castInstance) address() (addr string, seen time.Time, ok bool) {
	host, found := hosts[i.host]
	if !found || i.name == "" {
		return "", time.Time{}, false
	}
	return netip.AddrPortFrom(host.ip, i.port).String(), host.seen, true
}

// lookup returns the most recently confirmed address for a friendly name.
func lookup(castName string) (addr string, seen time.Time, ok bool) {
	discoveryMu.Lock()
	defer discoveryMu.Unlock()
	for _, inst := range instances {
		if !strings.EqualFold(inst.name, castName) {
			continue
		}
		if a, s, found := inst.address(); found && (!ok || s.After(seen)) {
			addr, seen, ok = a, s, true
		}
	}
	return addr, seen, ok
}

// rediscover asks the network for devices and waits for castName to answer.
func rediscover(castName string) (string, error) {
	start := time.Now()
	nextQuery := start
	for time.Since(start) < rediscoverTimeout {
		if !time.Now().Before(nextQuery) {
			sendQuery()
			nextQuery = time.Now().Add(time.Second)
		}
		time.Sleep(25 * time.Millisecond)
		if addr, seen, ok := lookup(castName); ok && seen.After(start) {
			return addr, nil
		}
	}
	return "", fmt.Errorf("%q did not answer discovery (is it powered on, and is castName its exact Google Home name?)", castName)
}
