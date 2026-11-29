//go:build js && wasm

// The VM's HTTPS, for Playgrounds with network = "fetch" (see intercept.mjs, and worker.mjs,
// which runs this module in a Worker). v86's fetch backend only handles plain HTTP on port 80; this module terminates the
// guest's TLS connections in the page instead. A CA made when the module starts signs a
// certificate for each host name the guest asks for (SNI), the guest trusts that CA, and each
// decrypted HTTP request goes to a JS fetch function, its response back over TLS. CORS still
// decides what the guest can read. The CA's key never leaves the page, and only that page's
// VM trusts it.
//
// The guest's first HTTPS requests are slow (seconds: OpenSSL is still cold in the emulated
// CPU), so the Playground's Command makes two warm-up requests in the background to
// https://192.168.86.1/, v86's fake router. Those are answered here with 204 No Content, with
// no DNS lookup and no fetch().
//
// JS API, on globalThis.playterminalTls:
//
//	ca()                       the CA certificate, PEM
//	open(write, close, fetch)  a new guest connection; returns its id
//	  write(Uint8Array)        bytes to send to the guest
//	  close(warmUp)            close the guest's TCP connection; warmUp: it was a warm-up
//	  fetch(url, method, headers, body)
//	                           -> Promise<{status, statusText, headers, read}>, headers as
//	                           [name, value] pairs, read() -> Promise<Uint8Array or null>, the
//	                           next piece of the body or null at its end
//	data(id, Uint8Array)       bytes from the guest
//	eof(id)                    the guest closed its side
//
// Response bodies are streamed to the guest as they arrive, without Content-Length (fetch()
// may have decompressed them): the guest reads until the connection closes.
package main

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"strings"
	"sync"
	"syscall/js"
	"time"
)

// The address of v86's fake router, which the warm-up requests go to.
const warmUpHost = "192.168.86.1"

var (
	caCert  *x509.Certificate
	caKey   *ecdsa.PrivateKey
	caPEM   string
	leafKey *ecdsa.PrivateKey
	leaves  sync.Map // host -> *tls.Certificate
)

func serial() *big.Int {
	n, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	return n
}

// The guest's clock comes from the Snapshot, so the validity window is wide.
func validity() (time.Time, time.Time) {
	now := time.Now()
	return now.AddDate(-10, 0, 0), now.AddDate(10, 0, 0)
}

func initCA() {
	var err error
	caKey, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	must(err)
	leafKey, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	must(err)
	from, to := validity()
	tmpl := &x509.Certificate{
		SerialNumber:          serial(),
		Subject:               pkix.Name{CommonName: "PlayTerminal VM CA", Organization: []string{"PlayTerminal"}},
		NotBefore:             from,
		NotAfter:              to,
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature | x509.KeyUsageCRLSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &caKey.PublicKey, caKey)
	must(err)
	caCert, err = x509.ParseCertificate(der)
	must(err)
	caPEM = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
	_, err = leafFor(warmUpHost) // ready before the first warm-up
	must(err)
}

func leafFor(host string) (*tls.Certificate, error) {
	if host == "" {
		return nil, errors.New("no SNI")
	}
	if c, ok := leaves.Load(host); ok {
		return c.(*tls.Certificate), nil
	}
	from, to := validity()
	tmpl := &x509.Certificate{
		SerialNumber: serial(),
		Subject:      pkix.Name{CommonName: host},
		NotBefore:    from,
		NotAfter:     to,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	if ip := net.ParseIP(host); ip != nil {
		tmpl.IPAddresses = []net.IP{ip}
	} else {
		tmpl.DNSNames = []string{host}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		return nil, err
	}
	c := &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: leafKey}
	leaves.Store(host, c)
	return c, nil
}

// guestConn is a net.Conn over the guest's TCP connection: JS pushes bytes in, writes go out
// through a JS callback. JS callbacks must not block, so input goes through a queue.
type guestConn struct {
	mu      sync.Mutex
	cond    *sync.Cond
	queue   [][]byte
	eof     bool
	write   js.Value
	closeFn js.Value
	once    sync.Once
	warmUp  bool // the connection carried a warm-up request
}

func (c *guestConn) push(b []byte) {
	c.mu.Lock()
	c.queue = append(c.queue, b)
	c.mu.Unlock()
	c.cond.Signal()
}

func (c *guestConn) setEOF() {
	c.mu.Lock()
	c.eof = true
	c.mu.Unlock()
	c.cond.Signal()
}

func (c *guestConn) Read(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for len(c.queue) == 0 && !c.eof {
		c.cond.Wait()
	}
	if len(c.queue) == 0 {
		return 0, io.EOF
	}
	n := copy(p, c.queue[0])
	if n == len(c.queue[0]) {
		c.queue = c.queue[1:]
	} else {
		c.queue[0] = c.queue[0][n:]
	}
	return n, nil
}

func (c *guestConn) Write(p []byte) (int, error) {
	u := js.Global().Get("Uint8Array").New(len(p))
	js.CopyBytesToJS(u, p)
	c.write.Invoke(u)
	return len(p), nil
}

func (c *guestConn) Close() error {
	c.once.Do(func() { c.closeFn.Invoke(c.warmUp) })
	return nil
}

type addr struct{}

func (addr) Network() string { return "tcp" }
func (addr) String() string  { return "guest" }

func (c *guestConn) LocalAddr() net.Addr                { return addr{} }
func (c *guestConn) RemoteAddr() net.Addr               { return addr{} }
func (c *guestConn) SetDeadline(t time.Time) error      { return nil }
func (c *guestConn) SetReadDeadline(t time.Time) error  { return nil }
func (c *guestConn) SetWriteDeadline(t time.Time) error { return nil }

func await(p js.Value) (js.Value, error) {
	type result struct {
		v   js.Value
		err error
	}
	ch := make(chan result, 1)
	var then, catch js.Func
	then = js.FuncOf(func(_ js.Value, args []js.Value) any {
		ch <- result{v: args[0]}
		return nil
	})
	catch = js.FuncOf(func(_ js.Value, args []js.Value) any {
		ch <- result{err: errors.New(args[0].Call("toString").String())}
		return nil
	})
	p.Call("then", then, catch)
	r := <-ch
	then.Release()
	catch.Release()
	return r.v, r.err
}

// Headers fetch() refuses or manages itself.
var dropRequest = map[string]bool{
	"Host": true, "Connection": true, "Keep-Alive": true, "Content-Length": true,
	"Transfer-Encoding": true, "Accept-Encoding": true, "Upgrade": true,
	"Proxy-Connection": true, "Te": true, "Trailer": true,
}

// Headers that describe fetch()'s transfer, not the body it hands over.
var dropResponse = map[string]bool{
	"content-encoding": true, "content-length": true, "transfer-encoding": true,
	"connection": true, "keep-alive": true,
}

func handle(conn *guestConn, fetch js.Value) {
	defer conn.Close()
	var sni string
	tc := tls.Server(conn, &tls.Config{
		GetCertificate: func(h *tls.ClientHelloInfo) (*tls.Certificate, error) {
			sni = h.ServerName
			return leafFor(h.ServerName)
		},
		NextProtos: []string{"http/1.1"},
	})
	if err := tc.Handshake(); err != nil {
		fmt.Println("playterminalTls: handshake:", err)
		return
	}
	defer tc.Close()
	// One request per connection: the response says Connection: close.
	req, err := http.ReadRequest(bufio.NewReader(tc))
	if err != nil {
		if err != io.EOF {
			fmt.Println("playterminalTls: request:", err)
		}
		return
	}
	host := req.Host
	if host == "" {
		host = sni
	}
	if host == warmUpHost {
		conn.warmUp = true
		(&http.Response{
			StatusCode: 204, Status: "204 No Content", ProtoMajor: 1, ProtoMinor: 1,
			Header: http.Header{}, Body: http.NoBody, Close: true,
		}).Write(tc)
		return
	}
	url := "https://" + host + req.URL.RequestURI()
	headers := js.Global().Get("Array").New()
	for k, vs := range req.Header {
		if dropRequest[k] || strings.HasPrefix(k, "Proxy-") {
			continue
		}
		for _, v := range vs {
			headers.Call("push", js.ValueOf([]any{k, v}))
		}
	}
	body := js.Null()
	if req.Method != "GET" && req.Method != "HEAD" {
		b, _ := io.ReadAll(req.Body)
		u := js.Global().Get("Uint8Array").New(len(b))
		js.CopyBytesToJS(u, b)
		body = u
	}
	resp := &http.Response{
		Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1, Header: http.Header{}, Close: true,
	}
	r, err := await(fetch.Invoke(url, req.Method, headers, body))
	if err != nil {
		fmt.Println("playterminalTls: fetch", url, err)
		msg := err.Error() + "\n"
		resp.StatusCode, resp.Status = 502, "502 Fetch Error"
		resp.ContentLength = int64(len(msg))
		resp.Body = io.NopCloser(strings.NewReader(msg))
		resp.Write(tc)
		return
	}
	resp.StatusCode = r.Get("status").Int()
	resp.Status = fmt.Sprintf("%d %s", resp.StatusCode, r.Get("statusText").String())
	h := r.Get("headers")
	for i := 0; i < h.Length(); i++ {
		if k := strings.ToLower(h.Index(i).Index(0).String()); !dropResponse[k] {
			resp.Header.Add(k, h.Index(i).Index(1).String())
		}
	}
	resp.ContentLength = -1 // unknown: the body ends when the connection closes
	resp.Body = io.NopCloser(&jsBody{read: r.Get("read")})
	if req.Method == "HEAD" {
		resp.ContentLength, resp.Body = 0, http.NoBody
	}
	if err := resp.Write(tc); err != nil {
		fmt.Println("playterminalTls: response", url, err) // the guest gets it cut short
	}
}

// jsBody is a response body read piece by piece through fetch's read() (see the JS API).
type jsBody struct {
	read js.Value
	buf  []byte
}

func (b *jsBody) Read(p []byte) (int, error) {
	for len(b.buf) == 0 {
		v, err := await(b.read.Invoke())
		if err != nil {
			return 0, err
		}
		if v.IsNull() {
			return 0, io.EOF
		}
		b.buf = make([]byte, v.Length())
		js.CopyBytesToGo(b.buf, v)
	}
	n := copy(p, b.buf)
	b.buf = b.buf[n:]
	return n, nil
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	initCA()
	var conns sync.Map
	next := 0
	api := js.Global().Get("Object").New()
	api.Set("ca", js.FuncOf(func(js.Value, []js.Value) any { return caPEM }))
	api.Set("open", js.FuncOf(func(_ js.Value, a []js.Value) any {
		next++
		c := &guestConn{write: a[0], closeFn: a[1]}
		c.cond = sync.NewCond(&c.mu)
		conns.Store(next, c)
		go func(id int) {
			handle(c, a[2])
			conns.Delete(id)
		}(next)
		return next
	}))
	api.Set("data", js.FuncOf(func(_ js.Value, a []js.Value) any {
		if c, ok := conns.Load(a[0].Int()); ok {
			b := make([]byte, a[1].Length())
			js.CopyBytesToGo(b, a[1])
			c.(*guestConn).push(b)
		}
		return nil
	}))
	api.Set("eof", js.FuncOf(func(_ js.Value, a []js.Value) any {
		if c, ok := conns.Load(a[0].Int()); ok {
			c.(*guestConn).setEOF()
		}
		return nil
	}))
	js.Global().Set("playterminalTls", api)
	select {}
}
