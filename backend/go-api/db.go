package main

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
)

func newID() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// migrate creates the core tables if they do not exist yet. Safe to run on
// every boot; it never drops or alters existing data.
func migrate(db *sql.DB) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS users (
			id VARCHAR(32) PRIMARY KEY,
			username VARCHAR(64) NOT NULL UNIQUE,
			email VARCHAR(255) NOT NULL UNIQUE,
			display_name VARCHAR(128) NOT NULL,
			password_hash VARCHAR(255) NOT NULL,
			bio TEXT NOT NULL,
			avatar_url TEXT NULL,
			cover_url TEXT NULL,
			is_admin TINYINT(1) NOT NULL DEFAULT 0,
			created_at BIGINT NOT NULL,
			last_seen_at BIGINT NULL
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
		`CREATE TABLE IF NOT EXISTS sessions (
			token_hash CHAR(64) PRIMARY KEY,
			user_id VARCHAR(32) NOT NULL,
			expires_at BIGINT NOT NULL,
			created_at BIGINT NOT NULL,
			INDEX idx_sessions_user (user_id),
			CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
		`CREATE TABLE IF NOT EXISTS posts (
			id VARCHAR(32) PRIMARY KEY,
			user_id VARCHAR(32) NOT NULL,
			body TEXT NOT NULL,
			photo_url TEXT NULL,
			created_at BIGINT NOT NULL,
			INDEX idx_posts_created (created_at DESC),
			INDEX idx_posts_user (user_id, created_at DESC),
			CONSTRAINT fk_posts_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
		`CREATE TABLE IF NOT EXISTS comments (
			id VARCHAR(32) PRIMARY KEY,
			post_id VARCHAR(32) NOT NULL,
			user_id VARCHAR(32) NOT NULL,
			parent_id VARCHAR(32) NULL,
			body TEXT NOT NULL,
			created_at BIGINT NOT NULL,
			INDEX idx_comments_post (post_id, created_at),
			CONSTRAINT fk_comments_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
			CONSTRAINT fk_comments_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
		`CREATE TABLE IF NOT EXISTS reactions (
			post_id VARCHAR(32) NOT NULL,
			user_id VARCHAR(32) NOT NULL,
			type VARCHAR(16) NOT NULL,
			created_at BIGINT NOT NULL,
			PRIMARY KEY (post_id, user_id),
			INDEX idx_reactions_post (post_id, type),
			CONSTRAINT fk_reactions_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
			CONSTRAINT fk_reactions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
		`CREATE TABLE IF NOT EXISTS follows (
			follower_id VARCHAR(32) NOT NULL,
			following_id VARCHAR(32) NOT NULL,
			created_at BIGINT NOT NULL,
			PRIMARY KEY (follower_id, following_id),
			INDEX idx_follows_following (following_id),
			CONSTRAINT fk_follows_follower FOREIGN KEY (follower_id) REFERENCES users(id) ON DELETE CASCADE,
			CONSTRAINT fk_follows_following FOREIGN KEY (following_id) REFERENCES users(id) ON DELETE CASCADE
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
		`CREATE TABLE IF NOT EXISTS messages (
			id VARCHAR(32) PRIMARY KEY,
			sender_id VARCHAR(32) NOT NULL,
			receiver_id VARCHAR(32) NOT NULL,
			body TEXT NOT NULL,
			created_at BIGINT NOT NULL,
			read_at BIGINT NULL,
			INDEX idx_messages_pair (sender_id, receiver_id, created_at),
			INDEX idx_messages_receiver (receiver_id, created_at),
			CONSTRAINT fk_messages_sender FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
			CONSTRAINT fk_messages_receiver FOREIGN KEY (receiver_id) REFERENCES users(id) ON DELETE CASCADE
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
		`CREATE TABLE IF NOT EXISTS notifications (
			id VARCHAR(32) PRIMARY KEY,
			user_id VARCHAR(32) NOT NULL,
			actor_id VARCHAR(32) NULL,
			type VARCHAR(32) NOT NULL,
			post_id VARCHAR(32) NULL,
			body VARCHAR(255) NOT NULL DEFAULT '',
			created_at BIGINT NOT NULL,
			read_at BIGINT NULL,
			INDEX idx_notifications_user (user_id, created_at DESC),
			CONSTRAINT fk_notifications_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
	}
	for _, stmt := range stmts {
		if _, err := db.Exec(stmt); err != nil {
			return err
		}
	}
	return nil
}
