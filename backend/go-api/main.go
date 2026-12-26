// dnjbook Go API — Gin + MySQL core backend (parallel to the live
// Cloudflare Pages Functions backend; see ../README.md for parity notes).
package main

import (
	"database/sql"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	_ "github.com/go-sql-driver/mysql"
)

type server struct {
	db             *sql.DB
	sessionDays    int
	realtimeURL    string
	realtimeSecret string
	httpClient     *http.Client
}

func env(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	dsn := fmt.Sprintf("%s:%s@tcp(%s:%s)/%s?parseTime=true&charset=utf8mb4&collation=utf8mb4_unicode_ci",
		env("DB_USER", "dnjbook"), env("DB_PASSWORD", "change-me-app"),
		env("DB_HOST", "mysql"), env("DB_PORT", "3306"), env("DB_NAME", "dnjbook"))

	db, err := openWithRetry(dsn)
	if err != nil {
		log.Fatalf("mysql connect: %v", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(25)
	db.SetMaxIdleConns(10)
	db.SetConnMaxLifetime(5 * time.Minute)

	if err := migrate(db); err != nil {
		log.Fatalf("migrate: %v", err)
	}

	days, _ := strconv.Atoi(env("SESSION_DAYS", "30"))
	if days <= 0 {
		days = 30
	}
	s := &server{
		db:             db,
		sessionDays:    days,
		realtimeURL:    strings.TrimRight(env("REALTIME_URL", ""), "/"),
		realtimeSecret: env("REALTIME_SECRET", ""),
		httpClient:     &http.Client{Timeout: 3 * time.Second},
	}

	gin.SetMode(env("GIN_MODE", gin.ReleaseMode))
	r := gin.New()
	r.Use(gin.Logger(), gin.Recovery(), corsMiddleware())

	r.GET("/api/health", s.health)

	auth := r.Group("/api/auth")
	auth.POST("/signup", s.signup)
	auth.POST("/login", s.login)
	auth.POST("/logout", s.requireAuth(), s.logout)

	r.GET("/api/me", s.requireAuth(), s.me)
	r.PATCH("/api/me", s.requireAuth(), s.updateMe)
	r.POST("/api/me/password", s.requireAuth(), s.changePassword)

	r.GET("/api/feed", s.optionalAuth(), s.feed)
	r.GET("/api/posts", s.optionalAuth(), s.feed)
	r.POST("/api/posts", s.requireAuth(), s.createPost)
	r.GET("/api/posts/:id/comments", s.optionalAuth(), s.listComments)
	r.POST("/api/posts/:id/comments", s.requireAuth(), s.createComment)
	r.POST("/api/posts/:id/reactions", s.requireAuth(), s.setReaction)

	r.GET("/api/users/:username", s.optionalAuth(), s.profile)
	r.POST("/api/users/:id/follow", s.requireAuth(), s.toggleFollow)
	r.GET("/api/search", s.optionalAuth(), s.search)

	r.GET("/api/messages", s.requireAuth(), s.conversations)
	r.GET("/api/messages/:userId", s.requireAuth(), s.messageHistory)
	r.POST("/api/messages", s.requireAuth(), s.sendMessage)

	r.GET("/api/notifications", s.requireAuth(), s.notifications)
	r.POST("/api/notifications/read", s.requireAuth(), s.markNotificationsRead)

	port := env("PORT", "8080")
	log.Printf("dnjbook go-api listening on :%s", port)
	if err := r.Run(":" + port); err != nil {
		log.Fatalf("run: %v", err)
	}
}

func openWithRetry(dsn string) (*sql.DB, error) {
	var lastErr error
	for i := 0; i < 30; i++ {
		db, err := sql.Open("mysql", dsn)
		if err == nil {
			if err = db.Ping(); err == nil {
				return db, nil
			}
			db.Close()
		}
		lastErr = err
		log.Printf("waiting for mysql (%d/30): %v", i+1, err)
		time.Sleep(2 * time.Second)
	}
	return nil, lastErr
}

func corsMiddleware() gin.HandlerFunc {
	allowed := map[string]bool{}
	for _, o := range strings.Split(env("CORS_ORIGIN", "http://localhost:8788,https://dnjbook.pages.dev"), ",") {
		allowed[strings.TrimSpace(o)] = true
	}
	return func(c *gin.Context) {
		origin := c.GetHeader("Origin")
		if origin != "" && (allowed[origin] || allowed["*"]) {
			c.Header("Access-Control-Allow-Origin", origin)
			c.Header("Access-Control-Allow-Credentials", "true")
			c.Header("Access-Control-Allow-Headers", "Authorization, Content-Type")
			c.Header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
			c.Header("Vary", "Origin")
		}
		if c.Request.Method == http.MethodOptions {
			c.AbortWithStatus(http.StatusNoContent)
			return
		}
		c.Next()
	}
}

func (s *server) health(c *gin.Context) {
	if err := s.db.Ping(); err != nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"ok": false, "error": "database unavailable"})
		return
	}
	var users int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&users)
	c.JSON(http.StatusOK, gin.H{"ok": true, "users": users, "time": time.Now().UnixMilli(), "backend": "go"})
}
