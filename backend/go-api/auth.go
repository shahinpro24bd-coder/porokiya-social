package main

import (
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/go-sql-driver/mysql"
	"golang.org/x/crypto/bcrypt"
)

type user struct {
	ID          string  `json:"id"`
	Username    string  `json:"username"`
	Email       string  `json:"email,omitempty"`
	DisplayName string  `json:"displayName"`
	Bio         string  `json:"bio"`
	AvatarURL   *string `json:"avatarUrl"`
	CoverURL    *string `json:"coverUrl"`
	IsAdmin     bool    `json:"isAdmin"`
	CreatedAt   int64   `json:"createdAt"`
}

var (
	usernameRe = regexp.MustCompile(`^[A-Za-z0-9_.]{3,64}$`)
	emailRe    = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)
)

func validUsername(u string) bool {
	return usernameRe.MatchString(u) && !strings.HasPrefix(u, ".") && !strings.HasSuffix(u, ".")
}

func (s *server) scanUser(row interface{ Scan(...any) error }, withEmail bool) (*user, error) {
	var u user
	var isAdmin int
	var email sql.NullString
	dest := []any{&u.ID, &u.Username, &u.DisplayName, &u.Bio, &u.AvatarURL, &u.CoverURL, &isAdmin, &u.CreatedAt}
	if withEmail {
		dest = []any{&u.ID, &u.Username, &email, &u.DisplayName, &u.Bio, &u.AvatarURL, &u.CoverURL, &isAdmin, &u.CreatedAt}
	}
	if err := row.Scan(dest...); err != nil {
		return nil, err
	}
	u.IsAdmin = isAdmin == 1
	if withEmail {
		u.Email = email.String
	}
	return &u, nil
}

const userCols = `id, username, display_name, bio, avatar_url, cover_url, is_admin, created_at`
const userColsEmail = `id, username, email, display_name, bio, avatar_url, cover_url, is_admin, created_at`

func (s *server) userByID(id string, withEmail bool) (*user, error) {
	cols := userCols
	if withEmail {
		cols = userColsEmail
	}
	return s.scanUser(s.db.QueryRow(`SELECT `+cols+` FROM users WHERE id = ?`, id), withEmail)
}

func (s *server) createSession(c *gin.Context, userID string) (string, error) {
	token := newID() + newID()
	now := time.Now()
	expires := now.Add(time.Duration(s.sessionDays) * 24 * time.Hour)
	_, err := s.db.Exec(`INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)`,
		hashToken(token), userID, expires.UnixMilli(), now.UnixMilli())
	if err != nil {
		return "", err
	}
	c.SetCookie("dnj_session", token, s.sessionDays*24*3600, "/", "", false, true)
	return token, nil
}

func requestToken(c *gin.Context) string {
	if h := c.GetHeader("Authorization"); strings.HasPrefix(h, "Bearer ") {
		return strings.TrimSpace(strings.TrimPrefix(h, "Bearer "))
	}
	if cookie, err := c.Cookie("dnj_session"); err == nil {
		return cookie
	}
	return ""
}

func (s *server) currentUser(c *gin.Context) *user {
	token := requestToken(c)
	if token == "" {
		return nil
	}
	var userID string
	err := s.db.QueryRow(`SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?`,
		hashToken(token), time.Now().UnixMilli()).Scan(&userID)
	if err != nil {
		return nil
	}
	u, err := s.userByID(userID, true)
	if err != nil {
		return nil
	}
	return u
}

func (s *server) requireAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		u := s.currentUser(c)
		if u == nil {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "login required"})
			return
		}
		c.Set("user", u)
		c.Next()
	}
}

func (s *server) optionalAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		if u := s.currentUser(c); u != nil {
			c.Set("user", u)
		}
		c.Next()
	}
}

func authUser(c *gin.Context) *user {
	if v, ok := c.Get("user"); ok {
		if u, ok := v.(*user); ok {
			return u
		}
	}
	return nil
}

type signupReq struct {
	Username    string `json:"username"`
	Email       string `json:"email"`
	DisplayName string `json:"displayName"`
	Password    string `json:"password"`
}

func (s *server) signup(c *gin.Context) {
	var req signupReq
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid json"})
		return
	}
	req.Username = strings.TrimSpace(req.Username)
	req.Email = strings.ToLower(strings.TrimSpace(req.Email))
	req.DisplayName = strings.TrimSpace(req.DisplayName)
	if req.DisplayName == "" {
		req.DisplayName = req.Username
	}
	if !validUsername(req.Username) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "username must be 3-64 chars: letters, numbers, dot, underscore"})
		return
	}
	if !emailRe.MatchString(req.Email) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid email"})
		return
	}
	if len(req.Password) < 6 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "password must be at least 6 characters"})
		return
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(req.Password), bcrypt.DefaultCost)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "password hash failed"})
		return
	}
	var count int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&count)
	isAdmin := 0
	if count == 0 { // first registered account becomes admin (same rule as live site)
		isAdmin = 1
	}
	id := newID()
	now := time.Now().UnixMilli()
	_, err = s.db.Exec(`INSERT INTO users (id, username, email, display_name, password_hash, bio, is_admin, created_at)
		VALUES (?, ?, ?, ?, ?, '', ?, ?)`, id, req.Username, req.Email, req.DisplayName, string(hash), isAdmin, now)
	if err != nil {
		var myErr *mysql.MySQLError
		if errors.As(err, &myErr) && myErr.Number == 1062 {
			c.JSON(http.StatusConflict, gin.H{"error": "username or email already taken"})
			return
		}
		c.JSON(http.StatusInternalServerError, gin.H{"error": "signup failed"})
		return
	}
	token, err := s.createSession(c, id)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "session failed"})
		return
	}
	u, _ := s.userByID(id, true)
	c.JSON(http.StatusCreated, gin.H{"user": u, "token": token})
}

type loginReq struct {
	Identifier string `json:"identifier"` // username or email
	Username   string `json:"username"`
	Email      string `json:"email"`
	Password   string `json:"password"`
}

func (s *server) login(c *gin.Context) {
	var req loginReq
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid json"})
		return
	}
	identifier := strings.TrimSpace(req.Identifier)
	if identifier == "" {
		identifier = strings.TrimSpace(req.Username)
	}
	if identifier == "" {
		identifier = strings.ToLower(strings.TrimSpace(req.Email))
	}
	var id, hash string
	err := s.db.QueryRow(`SELECT id, password_hash FROM users WHERE username = ? OR email = ?`,
		identifier, strings.ToLower(identifier)).Scan(&id, &hash)
	if err != nil || bcrypt.CompareHashAndPassword([]byte(hash), []byte(req.Password)) != nil {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "wrong username/email or password"})
		return
	}
	_, _ = s.db.Exec(`UPDATE users SET last_seen_at = ? WHERE id = ?`, time.Now().UnixMilli(), id)
	token, err := s.createSession(c, id)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "session failed"})
		return
	}
	u, _ := s.userByID(id, true)
	c.JSON(http.StatusOK, gin.H{"user": u, "token": token})
}

func (s *server) logout(c *gin.Context) {
	if token := requestToken(c); token != "" {
		_, _ = s.db.Exec(`DELETE FROM sessions WHERE token_hash = ?`, hashToken(token))
	}
	c.SetCookie("dnj_session", "", -1, "/", "", false, true)
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func (s *server) me(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"user": authUser(c)})
}

type updateMeReq struct {
	DisplayName *string `json:"displayName"`
	Bio         *string `json:"bio"`
	AvatarURL   *string `json:"avatarUrl"`
	CoverURL    *string `json:"coverUrl"`
}

func (s *server) updateMe(c *gin.Context) {
	u := authUser(c)
	var req updateMeReq
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid json"})
		return
	}
	if req.DisplayName != nil {
		name := strings.TrimSpace(*req.DisplayName)
		if name == "" || len(name) > 128 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid displayName"})
			return
		}
		_, _ = s.db.Exec(`UPDATE users SET display_name = ? WHERE id = ?`, name, u.ID)
	}
	if req.Bio != nil {
		_, _ = s.db.Exec(`UPDATE users SET bio = ? WHERE id = ?`, *req.Bio, u.ID)
	}
	if req.AvatarURL != nil {
		_, _ = s.db.Exec(`UPDATE users SET avatar_url = ? WHERE id = ?`, nullIfEmpty(*req.AvatarURL), u.ID)
	}
	if req.CoverURL != nil {
		_, _ = s.db.Exec(`UPDATE users SET cover_url = ? WHERE id = ?`, nullIfEmpty(*req.CoverURL), u.ID)
	}
	fresh, _ := s.userByID(u.ID, true)
	c.JSON(http.StatusOK, gin.H{"user": fresh})
}

func nullIfEmpty(v string) any {
	if strings.TrimSpace(v) == "" {
		return nil
	}
	return v
}

type passwordReq struct {
	CurrentPassword string `json:"currentPassword"`
	NewPassword     string `json:"newPassword"`
}

func (s *server) changePassword(c *gin.Context) {
	u := authUser(c)
	var req passwordReq
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid json"})
		return
	}
	if len(req.NewPassword) < 6 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "new password must be at least 6 characters"})
		return
	}
	var hash string
	if err := s.db.QueryRow(`SELECT password_hash FROM users WHERE id = ?`, u.ID).Scan(&hash); err != nil ||
		bcrypt.CompareHashAndPassword([]byte(hash), []byte(req.CurrentPassword)) != nil {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "current password is wrong"})
		return
	}
	newHash, err := bcrypt.GenerateFromPassword([]byte(req.NewPassword), bcrypt.DefaultCost)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "password hash failed"})
		return
	}
	if _, err := s.db.Exec(`UPDATE users SET password_hash = ? WHERE id = ?`, string(newHash), u.ID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "password update failed"})
		return
	}
	// Invalidate other sessions, keep the current one.
	if token := requestToken(c); token != "" {
		_, _ = s.db.Exec(`DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?`, u.ID, hashToken(token))
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}
