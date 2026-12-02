package cli

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
)

// defaultCloudURL is AO Cloud's production API, used when neither --cloud-url,
// AO_CLOUD_URL nor the daemon's settings name another.
const defaultCloudURL = "https://api.aoagents.dev"

const (
	cloudCLIAuthFile = "cloud-cli-auth.json"
	cloudCLIAuthLock = "cloud-cli-auth.lock"
	// An access token this close to expiry is refreshed before it is used.
	cloudTokenRefreshMargin = 60 * time.Second
)

// errCloudSignedOut means there is no usable `ao cloud` sign-in.
var errCloudSignedOut = errors.New("not signed in to Orchestrator Cloud; run `ao cloud login`")

type workOSDeviceAuthorization struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

type workOSDeviceSession struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	User         struct {
		ID    string `json:"id"`
		Email string `json:"email"`
	} `json:"user"`
	Error            string `json:"error"`
	ErrorDescription string `json:"error_description"`
}

// cloudCLIAuth is the `ao cloud` sign-in, kept apart from the desktop's: WorkOS
// rotates refresh tokens, so two holders of one would sign each other out.
type cloudCLIAuth struct {
	CloudURL     string `json:"cloudUrl"`
	ClientID     string `json:"clientId"`
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	UserID       string `json:"userId"`
	UserEmail    string `json:"userEmail"`
	ActiveOrgID  string `json:"activeOrgId"`
}

func workOSClientID() string {
	if id := strings.TrimSpace(os.Getenv("AO_WORKOS_CLIENT_ID")); id != "" {
		return id
	}
	return defaultWorkOSClientID
}

// signInWithDeviceCode runs WorkOS's device authorization flow: the user
// approves the printed code on any signed-in browser or phone. purpose
// completes "To …, open this link"; again is the command that starts over.
func (c *commandContext) signInWithDeviceCode(ctx context.Context, out io.Writer, showQR bool, purpose, again string) (workOSDeviceSession, error) {
	clientID := workOSClientID()
	client := &http.Client{Timeout: 30 * time.Second}
	var device workOSDeviceAuthorization
	body, _ := json.Marshal(map[string]string{"client_id": clientID})
	if err := workOSPost(ctx, client, "/user_management/authorize/device", "application/json", bytes.NewReader(body), &device); err != nil {
		return workOSDeviceSession{}, fmt.Errorf("start sign-in: %w", err)
	}
	link := device.VerificationURIComplete
	if link == "" {
		link = device.VerificationURI
	}
	if _, err := fmt.Fprintf(out, "\nTo %s, open this link on any device and sign in:\n\n  %s\n\n", purpose, link); err != nil {
		return workOSDeviceSession{}, err
	}
	if showQR {
		if err := writeQR(out, link); err != nil {
			return workOSDeviceSession{}, err
		}
		if _, err := fmt.Fprintln(out, "Or scan this code with your phone's camera."); err != nil {
			return workOSDeviceSession{}, err
		}
	}
	if _, err := fmt.Fprintf(out, "Check that the page shows the code %s.\n\nWaiting for you to sign in...\n", device.UserCode); err != nil {
		return workOSDeviceSession{}, err
	}

	expired := fmt.Errorf("the sign-in link expired; run `%s` again", again)
	interval := 5 * time.Second
	if device.Interval > 0 {
		interval = time.Duration(device.Interval) * time.Second
	}
	expires := c.deps.Now().Add(time.Duration(max(device.ExpiresIn, 60)) * time.Second)
	form := url.Values{
		"grant_type":  {"urn:ietf:params:oauth:grant-type:device_code"},
		"device_code": {device.DeviceCode},
		"client_id":   {clientID},
	}.Encode()
	for {
		c.deps.Sleep(interval)
		if err := ctx.Err(); err != nil {
			return workOSDeviceSession{}, err
		}
		var session workOSDeviceSession
		err := workOSPost(ctx, client, "/user_management/authenticate", "application/x-www-form-urlencoded", strings.NewReader(form), &session)
		switch {
		case err == nil && session.AccessToken != "":
			if _, err := fmt.Fprintf(out, "Signed in as %s.\n", session.User.Email); err != nil {
				return workOSDeviceSession{}, err
			}
			return session, nil
		case session.Error == "authorization_pending":
		case session.Error == "slow_down":
			interval += 5 * time.Second
		case session.Error == "access_denied":
			return workOSDeviceSession{}, errors.New("sign-in was declined")
		case session.Error == "expired_token":
			return workOSDeviceSession{}, expired
		case err != nil && session.Error == "":
			// A dropped connection is retried until the code expires.
		default:
			return workOSDeviceSession{}, fmt.Errorf("sign-in failed: %s", session.Error)
		}
		if !c.deps.Now().Before(expires) {
			return workOSDeviceSession{}, expired
		}
	}
}

// workOSPost decodes the body into out for any status, so a 400 still yields
// its OAuth error field.
func workOSPost(ctx context.Context, client *http.Client, path, contentType string, body io.Reader, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, workOSAPIBase+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("Accept", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	data, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, out); err != nil && res.StatusCode < 300 {
		return err
	}
	if res.StatusCode >= 300 {
		return fmt.Errorf("WorkOS answered %d", res.StatusCode)
	}
	return nil
}

// cloudStateDir is where the `ao cloud` sign-in lives: the AO state root, so
// an isolated AO_DATA_DIR keeps its own.
func cloudStateDir() (string, error) {
	cfg, err := config.Load()
	if err != nil {
		return "", err
	}
	return cfg.StateDir, nil
}

func cloudAuthPath() (string, error) {
	dir, err := cloudStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, cloudCLIAuthFile), nil
}

// loadCloudAuth reads the saved sign-in; a missing one is errCloudSignedOut.
func loadCloudAuth() (cloudCLIAuth, error) {
	path, err := cloudAuthPath()
	if err != nil {
		return cloudCLIAuth{}, err
	}
	data, err := os.ReadFile(path) // #nosec G304 -- fixed file under the AO state dir.
	if errors.Is(err, os.ErrNotExist) {
		return cloudCLIAuth{}, errCloudSignedOut
	}
	if err != nil {
		return cloudCLIAuth{}, err
	}
	var auth cloudCLIAuth
	if err := json.Unmarshal(data, &auth); err != nil || auth.AccessToken == "" || auth.CloudURL == "" {
		return cloudCLIAuth{}, errCloudSignedOut
	}
	return auth, nil
}

// saveCloudAuth replaces the saved sign-in atomically, readable only by the user.
func saveCloudAuth(auth cloudCLIAuth) error {
	path, err := cloudAuthPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(auth, "", "  ") //nolint:gosec // G117: the CLI's own sign-in, kept in a 0600 file like the GitHub token store.
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), cloudCLIAuthFile+".*.tmp")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func deleteCloudAuth() (bool, error) {
	path, err := cloudAuthPath()
	if err != nil {
		return false, err
	}
	err = os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// withCloudAuthLock runs fn while holding the sign-in's file lock, so parallel
// `ao cloud` commands never use one rotating refresh token twice.
func withCloudAuthLock(ctx context.Context, fn func() error) error {
	dir, err := cloudStateDir()
	if err != nil {
		return err
	}
	lock, err := datadirlock.AcquireNamed(ctx, dir, cloudCLIAuthLock, 30*time.Second)
	if errors.Is(err, datadirlock.ErrUnsupported) {
		return fn()
	}
	if err != nil {
		return err
	}
	defer func() { _ = lock.Release() }()
	return fn()
}

// jwtExpiry reads a JWT's exp claim without verifying it; AO Cloud verifies
// the token, this only decides when to refresh it.
func jwtExpiry(token string) (time.Time, bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return time.Time{}, false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return time.Time{}, false
	}
	var claims struct {
		Exp int64 `json:"exp"`
	}
	if json.Unmarshal(payload, &claims) != nil || claims.Exp == 0 {
		return time.Time{}, false
	}
	return time.Unix(claims.Exp, 0), true
}

func (c *commandContext) tokenExpiring(token string) bool {
	exp, ok := jwtExpiry(token)
	return ok && !c.deps.Now().Add(cloudTokenRefreshMargin).Before(exp)
}

// cloudAccessToken returns a usable access token for auth, refreshing it under
// the lock when it is about to expire. The refreshed sign-in is saved.
func (c *commandContext) cloudAccessToken(ctx context.Context, auth *cloudCLIAuth) (string, error) {
	if !c.tokenExpiring(auth.AccessToken) {
		return auth.AccessToken, nil
	}
	err := withCloudAuthLock(ctx, func() error {
		// Another command may have refreshed while this one waited.
		current, err := loadCloudAuth()
		if err != nil {
			return err
		}
		if current.CloudURL != auth.CloudURL {
			return errCloudSignedOut
		}
		if !c.tokenExpiring(current.AccessToken) {
			*auth = current
			return nil
		}
		if current.RefreshToken == "" {
			return errCloudSignedOut
		}
		refreshed, err := refreshWorkOSSession(ctx, current)
		if err != nil {
			return err
		}
		current.AccessToken = refreshed.AccessToken
		if refreshed.RefreshToken != "" {
			current.RefreshToken = refreshed.RefreshToken
		}
		if err := saveCloudAuth(current); err != nil {
			return err
		}
		*auth = current
		return nil
	})
	if err != nil {
		return "", err
	}
	return auth.AccessToken, nil
}

// refreshWorkOSSession trades the refresh token for a new access token (and a
// rotated refresh token) as a public client. A refresh token WorkOS no longer
// accepts means the user is signed out.
func refreshWorkOSSession(ctx context.Context, auth cloudCLIAuth) (workOSDeviceSession, error) {
	clientID := auth.ClientID
	if clientID == "" {
		clientID = workOSClientID()
	}
	form := url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {auth.RefreshToken},
		"client_id":     {clientID},
	}.Encode()
	client := &http.Client{Timeout: 30 * time.Second}
	var session workOSDeviceSession
	err := workOSPost(ctx, client, "/user_management/authenticate", "application/x-www-form-urlencoded", strings.NewReader(form), &session)
	if session.Error != "" {
		return workOSDeviceSession{}, fmt.Errorf("your Orchestrator Cloud sign-in has ended (%s); run `ao cloud login`", session.Error)
	}
	if err != nil {
		return workOSDeviceSession{}, fmt.Errorf("refresh your Orchestrator Cloud sign-in: %w", err)
	}
	if session.AccessToken == "" {
		return workOSDeviceSession{}, errors.New("refresh your Orchestrator Cloud sign-in: WorkOS returned no access token")
	}
	return session, nil
}

// normalizeCloudURL validates an AO Cloud base URL and returns it without a
// trailing slash. Only https is allowed, except to a loopback host.
func normalizeCloudURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return "", fmt.Errorf("invalid Orchestrator Cloud URL %q", raw)
	}
	if u.Scheme == "http" {
		ip := net.ParseIP(u.Hostname())
		if u.Hostname() != "localhost" && (ip == nil || !ip.IsLoopback()) {
			return "", fmt.Errorf("the Orchestrator Cloud URL %q must use https", raw)
		}
	}
	u.Scheme = strings.ToLower(u.Scheme)
	u.Host = strings.ToLower(u.Host)
	u.RawQuery, u.Fragment = "", ""
	return strings.TrimRight(u.String(), "/"), nil
}

// explicitCloudURL is the URL chosen for this command: --cloud-url, else
// AO_CLOUD_URL, else empty.
func explicitCloudURL(flag string) (string, error) {
	raw := strings.TrimSpace(flag)
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv("AO_CLOUD_URL"))
	}
	if raw == "" {
		return "", nil
	}
	return normalizeCloudURL(raw)
}

// loginCloudURL picks the AO Cloud to sign in to: --cloud-url, AO_CLOUD_URL,
// the running daemon's cloud setting, then production.
func (c *commandContext) loginCloudURL(ctx context.Context, flag string) (string, error) {
	if explicit, err := explicitCloudURL(flag); explicit != "" || err != nil {
		return explicit, err
	}
	var settings struct {
		CloudControlPlaneURL string `json:"cloudControlPlaneUrl"`
	}
	reqCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if err := c.doJSON(reqCtx, http.MethodGet, "settings", nil, &settings); err == nil && strings.TrimSpace(settings.CloudControlPlaneURL) != "" {
		return normalizeCloudURL(settings.CloudControlPlaneURL)
	}
	return defaultCloudURL, nil
}

// signedInCloud loads the sign-in for a command. A --cloud-url or AO_CLOUD_URL
// naming another AO Cloud is refused rather than sent the token.
func signedInCloud(flag string) (cloudCLIAuth, error) {
	auth, err := loadCloudAuth()
	if err != nil {
		return cloudCLIAuth{}, err
	}
	explicit, err := explicitCloudURL(flag)
	if err != nil {
		return cloudCLIAuth{}, err
	}
	if explicit != "" && explicit != auth.CloudURL {
		return cloudCLIAuth{}, fmt.Errorf("signed in to %s, not %s; run `ao cloud login --cloud-url %s` to sign in there", auth.CloudURL, explicit, explicit)
	}
	return auth, nil
}
