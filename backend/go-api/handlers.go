package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

type post struct {
	ID            string  `json:"id"`
	Body          string  `json:"body"`
	PhotoURL      *string `json:"photoUrl"`
	CreatedAt     int64   `json:"createdAt"`
	Author        *user   `json:"author"`
	ReactionCount int     `json:"reactionCount"`
	CommentCount  int     `json:"commentCount"`
	MyReaction    *string `json:"myReaction"`
}

func clampLimit(c *gin.Context, def, max int) int {
	n, err := strconv.Atoi(c.DefaultQuery("limit", strconv.Itoa(def)))
	if err != nil || n <= 0 {
		return def
	}
	if n > max {
		return max
	}
	return n
}

func offsetOf(c *gin.Context) int {
	n, err := strconv.Atoi(c.DefaultQuery("offset", "0"))
	if err != nil || n < 0 {
		return 0
	}
	return n
}

// queryPosts runs the shared post-list query. where/args filter posts (alias p).
func (s *server) queryPosts(c *gin.Context, where string, args []any, limit, offset int) ([]post, error) {
	meID := ""
	if u := authUser(c); u != nil {
		meID = u.ID
	}
	q := `SELECT p.id, p.body, p.photo_url, p.created_at,
		u.id, u.username, u.display_name, u.bio, u.avatar_url, u.cover_url, u.is_admin, u.created_at,
		(SELECT COUNT(*) FROM reactions r WHERE r.post_id = p.id),
		(SELECT COUNT(*) FROM comments cm WHERE cm.post_id = p.id),
		(SELECT r2.type FROM reactions r2 WHERE r2.post_id = p.id AND r2.user_id = ?)
		FROM posts p JOIN users u ON u.id = p.user_id ` + where + `
		ORDER BY p.created_at DESC LIMIT ? OFFSET ?`
	fullArgs := append([]any{meID}, args...)
	fullArgs = append(fullArgs, limit, offset)
	rows, err := s.db.Query(q, fullArgs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	posts := []post{}
	for rows.Next() {
		var p post
		var author user
		var isAdmin int
		if err := rows.Scan(&p.ID, &p.Body, &p.PhotoURL, &p.CreatedAt,
			&author.ID, &author.Username, &author.DisplayName, &author.Bio,
			&author.AvatarURL, &author.CoverURL, &isAdmin, &author.CreatedAt,
			&p.ReactionCount, &p.CommentCount, &p.MyReaction); err != nil {
			return nil, err
		}
		author.IsAdmin = isAdmin == 1
		p.Author = &author
		posts = append(posts, p)
	}
	return posts, rows.Err()
}

func (s *server) feed(c *gin.Context) {
	posts, err := s.queryPosts(c, "", nil, clampLimit(c, 20, 50), offsetOf(c))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "feed failed"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"posts": posts})
}

type createPostReq struct {
	Body     string `json:"body"`
	PhotoURL string `json:"photoUrl"`
}

func (s *server) createPost(c *gin.Context) {
	u := authUser(c)
	var req createPostReq
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid json"})
		return
	}
	req.Body = strings.TrimSpace(req.Body)
	if req.Body == "" && strings.TrimSpace(req.PhotoURL) == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "post body or photoUrl required"})
		return
	}
	id := newID()
	now := time.Now().UnixMilli()
	if _, err := s.db.Exec(`INSERT INTO posts (id, user_id, body, photo_url, created_at) VALUES (?, ?, ?, ?, ?)`,
		id, u.ID, req.Body, nullIfEmpty(req.PhotoURL), now); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "post failed"})
		return
	}
	posts, _ := s.queryPosts(c, "WHERE p.id = ?", []any{id}, 1, 0)
	if len(posts) == 1 {
		c.JSON(http.StatusCreated, gin.H{"post": posts[0]})
		return
	}
	c.JSON(http.StatusCreated, gin.H{"post": gin.H{"id": id, "body": req.Body, "createdAt": now}})
}

type comment struct {
	ID        string  `json:"id"`
	PostID    string  `json:"postId"`
	ParentID  *string `json:"parentId"`
	Body      string  `json:"body"`
	CreatedAt int64   `json:"createdAt"`
	Author    *user   `json:"author"`
}

func (s *server) postExists(id string) (ownerID string, ok bool) {
	err := s.db.QueryRow(`SELECT user_id FROM posts WHERE id = ?`, id).Scan(&ownerID)
	return ownerID, err == nil
}

func (s *server) listComments(c *gin.Context) {
	postID := c.Param("id")
	if _, ok := s.postExists(postID); !ok {
		c.JSON(http.StatusNotFound, gin.H{"error": "post not found"})
		return
	}
	rows, err := s.db.Query(`SELECT cm.id, cm.post_id, cm.parent_id, cm.body, cm.created_at,
		u.id, u.username, u.display_name, u.bio, u.avatar_url, u.cover_url, u.is_admin, u.created_at
		FROM comments cm JOIN users u ON u.id = cm.user_id
		WHERE cm.post_id = ? ORDER BY cm.created_at ASC LIMIT ? OFFSET ?`,
		postID, clampLimit(c, 50, 200), offsetOf(c))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "comments failed"})
		return
	}
	defer rows.Close()
	comments := []comment{}
	for rows.Next() {
		var cm comment
		var author user
		var isAdmin int
		if err := rows.Scan(&cm.ID, &cm.PostID, &cm.ParentID, &cm.Body, &cm.CreatedAt,
			&author.ID, &author.Username, &author.DisplayName, &author.Bio,
			&author.AvatarURL, &author.CoverURL, &isAdmin, &author.CreatedAt); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "comments failed"})
			return
		}
		author.IsAdmin = isAdmin == 1
		cm.Author = &author
		comments = append(comments, cm)
	}
	c.JSON(http.StatusOK, gin.H{"comments": comments})
}

type createCommentReq struct {
	Body     string `json:"body"`
	ParentID string `json:"parentId"`
}

func (s *server) createComment(c *gin.Context) {
	u := authUser(c)
	postID := c.Param("id")
	ownerID, ok := s.postExists(postID)
	if !ok {
		c.JSON(http.StatusNotFound, gin.H{"error": "post not found"})
		return
	}
	var req createCommentReq
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Body) == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "comment body required"})
		return
	}
	id := newID()
	now := time.Now().UnixMilli()
	if _, err := s.db.Exec(`INSERT INTO comments (id, post_id, user_id, parent_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		id, postID, u.ID, nullIfEmpty(req.ParentID), strings.TrimSpace(req.Body), now); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "comment failed"})
		return
	}
	s.notify(ownerID, u.ID, "comment", postID, u.DisplayName+" commented on your post")
	c.JSON(http.StatusCreated, gin.H{"comment": gin.H{
		"id": id, "postId": postID, "body": strings.TrimSpace(req.Body), "createdAt": now, "author": u,
	}})
}

var reactionTypes = map[string]bool{
	"like": true, "love": true, "haha": true, "wow": true, "sad": true, "angry": true,
}

type reactionReq struct {
	Type string `json:"type"`
}

// setReaction sets/changes a reaction; sending the same type again removes it.
func (s *server) setReaction(c *gin.Context) {
	u := authUser(c)
	postID := c.Param("id")
	ownerID, ok := s.postExists(postID)
	if !ok {
		c.JSON(http.StatusNotFound, gin.H{"error": "post not found"})
		return
	}
	var req reactionReq
	if err := c.ShouldBindJSON(&req); err != nil || !reactionTypes[req.Type] {
		c.JSON(http.StatusBadRequest, gin.H{"error": "type must be one of like, love, haha, wow, sad, angry"})
		return
	}
	var existing string
	err := s.db.QueryRow(`SELECT type FROM reactions WHERE post_id = ? AND user_id = ?`, postID, u.ID).Scan(&existing)
	now := time.Now().UnixMilli()
	myReaction := req.Type
	switch {
	case err == sql.ErrNoRows:
		_, err = s.db.Exec(`INSERT INTO reactions (post_id, user_id, type, created_at) VALUES (?, ?, ?, ?)`,
			postID, u.ID, req.Type, now)
		if err == nil {
			s.notify(ownerID, u.ID, "reaction", postID, u.DisplayName+" reacted to your post")
		}
	case err == nil && existing == req.Type:
		_, err = s.db.Exec(`DELETE FROM reactions WHERE post_id = ? AND user_id = ?`, postID, u.ID)
		myReaction = ""
	case err == nil:
		_, err = s.db.Exec(`UPDATE reactions SET type = ?, created_at = ? WHERE post_id = ? AND user_id = ?`,
			req.Type, now, postID, u.ID)
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "reaction failed"})
		return
	}
	var count int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM reactions WHERE post_id = ?`, postID).Scan(&count)
	var mine any
	if myReaction != "" {
		mine = myReaction
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "myReaction": mine, "reactionCount": count})
}

func (s *server) profile(c *gin.Context) {
	u, err := s.scanUser(s.db.QueryRow(`SELECT `+userCols+` FROM users WHERE username = ?`, c.Param("username")), false)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "user not found"})
		return
	}
	var followers, following, postCount int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM follows WHERE following_id = ?`, u.ID).Scan(&followers)
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM follows WHERE follower_id = ?`, u.ID).Scan(&following)
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM posts WHERE user_id = ?`, u.ID).Scan(&postCount)
	isFollowing := false
	if me := authUser(c); me != nil && me.ID != u.ID {
		var n int
		_ = s.db.QueryRow(`SELECT COUNT(*) FROM follows WHERE follower_id = ? AND following_id = ?`, me.ID, u.ID).Scan(&n)
		isFollowing = n > 0
	}
	posts, _ := s.queryPosts(c, "WHERE p.user_id = ?", []any{u.ID}, clampLimit(c, 20, 50), offsetOf(c))
	c.JSON(http.StatusOK, gin.H{
		"user": u, "followers": followers, "following": following,
		"postCount": postCount, "isFollowing": isFollowing, "posts": posts,
	})
}

func (s *server) toggleFollow(c *gin.Context) {
	me := authUser(c)
	targetID := c.Param("id")
	if targetID == me.ID {
		c.JSON(http.StatusBadRequest, gin.H{"error": "cannot follow yourself"})
		return
	}
	target, err := s.userByID(targetID, false)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "user not found"})
		return
	}
	var n int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM follows WHERE follower_id = ? AND following_id = ?`, me.ID, targetID).Scan(&n)
	following := false
	if n > 0 {
		_, err = s.db.Exec(`DELETE FROM follows WHERE follower_id = ? AND following_id = ?`, me.ID, targetID)
	} else {
		_, err = s.db.Exec(`INSERT INTO follows (follower_id, following_id, created_at) VALUES (?, ?, ?)`,
			me.ID, targetID, time.Now().UnixMilli())
		following = true
		if err == nil {
			s.notify(target.ID, me.ID, "follow", "", me.DisplayName+" started following you")
		}
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "follow failed"})
		return
	}
	var followers int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM follows WHERE following_id = ?`, targetID).Scan(&followers)
	c.JSON(http.StatusOK, gin.H{"ok": true, "following": following, "followers": followers})
}

func (s *server) search(c *gin.Context) {
	q := strings.TrimSpace(c.Query("q"))
	if q == "" {
		c.JSON(http.StatusOK, gin.H{"users": []any{}, "posts": []any{}})
		return
	}
	like := "%" + q + "%"
	rows, err := s.db.Query(`SELECT `+userCols+` FROM users
		WHERE username LIKE ? OR display_name LIKE ? ORDER BY display_name ASC LIMIT 20`, like, like)
	users := []*user{}
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			if u, err := s.scanUser(rows, false); err == nil {
				users = append(users, u)
			}
		}
	}
	posts, _ := s.queryPosts(c, "WHERE p.body LIKE ?", []any{like}, 20, 0)
	c.JSON(http.StatusOK, gin.H{"users": users, "posts": posts})
}

// ---- messages ----

type message struct {
	ID         string `json:"id"`
	SenderID   string `json:"senderId"`
	ReceiverID string `json:"receiverId"`
	Body       string `json:"body"`
	CreatedAt  int64  `json:"createdAt"`
	ReadAt     *int64 `json:"readAt"`
}

func (s *server) conversations(c *gin.Context) {
	me := authUser(c)
	rows, err := s.db.Query(`
		SELECT u.id, u.username, u.display_name, u.bio, u.avatar_url, u.cover_url, u.is_admin, u.created_at,
			m.id, m.sender_id, m.receiver_id, m.body, m.created_at, m.read_at,
			(SELECT COUNT(*) FROM messages un WHERE un.sender_id = u.id AND un.receiver_id = ? AND un.read_at IS NULL)
		FROM messages m
		JOIN users u ON u.id = IF(m.sender_id = ?, m.receiver_id, m.sender_id)
		WHERE (m.sender_id = ? OR m.receiver_id = ?)
		  AND m.id = (SELECT m2.id FROM messages m2
			WHERE (m2.sender_id = m.sender_id AND m2.receiver_id = m.receiver_id)
			   OR (m2.sender_id = m.receiver_id AND m2.receiver_id = m.sender_id)
			ORDER BY m2.created_at DESC LIMIT 1)
		ORDER BY m.created_at DESC LIMIT 100`, me.ID, me.ID, me.ID, me.ID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "conversations failed"})
		return
	}
	defer rows.Close()
	type conversation struct {
		User        *user   `json:"user"`
		LastMessage message `json:"lastMessage"`
		Unread      int     `json:"unread"`
	}
	list := []conversation{}
	for rows.Next() {
		var conv conversation
		var other user
		var isAdmin int
		if err := rows.Scan(&other.ID, &other.Username, &other.DisplayName, &other.Bio,
			&other.AvatarURL, &other.CoverURL, &isAdmin, &other.CreatedAt,
			&conv.LastMessage.ID, &conv.LastMessage.SenderID, &conv.LastMessage.ReceiverID,
			&conv.LastMessage.Body, &conv.LastMessage.CreatedAt, &conv.LastMessage.ReadAt,
			&conv.Unread); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "conversations failed"})
			return
		}
		other.IsAdmin = isAdmin == 1
		conv.User = &other
		list = append(list, conv)
	}
	c.JSON(http.StatusOK, gin.H{"conversations": list})
}

func (s *server) messageHistory(c *gin.Context) {
	me := authUser(c)
	otherID := c.Param("userId")
	other, err := s.userByID(otherID, false)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "user not found"})
		return
	}
	rows, err := s.db.Query(`SELECT id, sender_id, receiver_id, body, created_at, read_at FROM messages
		WHERE (sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?)
		ORDER BY created_at DESC LIMIT ?`, me.ID, otherID, otherID, me.ID, clampLimit(c, 50, 200))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "messages failed"})
		return
	}
	defer rows.Close()
	msgs := []message{}
	for rows.Next() {
		var m message
		if err := rows.Scan(&m.ID, &m.SenderID, &m.ReceiverID, &m.Body, &m.CreatedAt, &m.ReadAt); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "messages failed"})
			return
		}
		msgs = append(msgs, m)
	}
	// Reverse to oldest-first for chat UI, then mark incoming as read.
	for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
		msgs[i], msgs[j] = msgs[j], msgs[i]
	}
	_, _ = s.db.Exec(`UPDATE messages SET read_at = ? WHERE sender_id = ? AND receiver_id = ? AND read_at IS NULL`,
		time.Now().UnixMilli(), otherID, me.ID)
	c.JSON(http.StatusOK, gin.H{"user": other, "messages": msgs})
}

type sendMessageReq struct {
	ToUserID string `json:"toUserId"`
	Body     string `json:"body"`
}

func (s *server) sendMessage(c *gin.Context) {
	me := authUser(c)
	var req sendMessageReq
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Body) == "" || req.ToUserID == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "toUserId and body required"})
		return
	}
	if req.ToUserID == me.ID {
		c.JSON(http.StatusBadRequest, gin.H{"error": "cannot message yourself"})
		return
	}
	if _, err := s.userByID(req.ToUserID, false); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "user not found"})
		return
	}
	m := message{
		ID: newID(), SenderID: me.ID, ReceiverID: req.ToUserID,
		Body: strings.TrimSpace(req.Body), CreatedAt: time.Now().UnixMilli(),
	}
	if _, err := s.db.Exec(`INSERT INTO messages (id, sender_id, receiver_id, body, created_at) VALUES (?, ?, ?, ?, ?)`,
		m.ID, m.SenderID, m.ReceiverID, m.Body, m.CreatedAt); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "message failed"})
		return
	}
	s.publish(req.ToUserID, "message", gin.H{"message": m, "from": me})
	c.JSON(http.StatusCreated, gin.H{"message": m})
}

// ---- notifications ----

func (s *server) notify(userID, actorID, typ, postID, body string) {
	if userID == "" || userID == actorID {
		return
	}
	_, _ = s.db.Exec(`INSERT INTO notifications (id, user_id, actor_id, type, post_id, body, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
		newID(), userID, nullIfEmpty(actorID), typ, nullIfEmpty(postID), body, time.Now().UnixMilli())
	s.publish(userID, "notification", gin.H{"type": typ, "postId": postID, "body": body})
}

func (s *server) notifications(c *gin.Context) {
	me := authUser(c)
	rows, err := s.db.Query(`SELECT n.id, n.type, n.post_id, n.body, n.created_at, n.read_at,
		u.id, u.username, u.display_name, u.bio, u.avatar_url, u.cover_url, u.is_admin, u.created_at
		FROM notifications n LEFT JOIN users u ON u.id = n.actor_id
		WHERE n.user_id = ? ORDER BY n.created_at DESC LIMIT ?`, me.ID, clampLimit(c, 50, 200))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "notifications failed"})
		return
	}
	defer rows.Close()
	type notification struct {
		ID        string  `json:"id"`
		Type      string  `json:"type"`
		PostID    *string `json:"postId"`
		Body      string  `json:"body"`
		CreatedAt int64   `json:"createdAt"`
		ReadAt    *int64  `json:"readAt"`
		Actor     *user   `json:"actor"`
	}
	list := []notification{}
	for rows.Next() {
		var n notification
		var actor user
		var actorID, username, displayName, bio sql.NullString
		var avatar, cover *string
		var isAdmin sql.NullInt64
		var actorCreated sql.NullInt64
		if err := rows.Scan(&n.ID, &n.Type, &n.PostID, &n.Body, &n.CreatedAt, &n.ReadAt,
			&actorID, &username, &displayName, &bio, &avatar, &cover, &isAdmin, &actorCreated); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "notifications failed"})
			return
		}
		if actorID.Valid {
			actor = user{ID: actorID.String, Username: username.String, DisplayName: displayName.String,
				Bio: bio.String, AvatarURL: avatar, CoverURL: cover,
				IsAdmin: isAdmin.Int64 == 1, CreatedAt: actorCreated.Int64}
			n.Actor = &actor
		}
		list = append(list, n)
	}
	var unread int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM notifications WHERE user_id = ? AND read_at IS NULL`, me.ID).Scan(&unread)
	c.JSON(http.StatusOK, gin.H{"notifications": list, "unread": unread})
}

func (s *server) markNotificationsRead(c *gin.Context) {
	me := authUser(c)
	_, _ = s.db.Exec(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL`,
		time.Now().UnixMilli(), me.ID)
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// publish pushes a realtime event to node-realtime (best effort, never blocks
// the API response on failure).
func (s *server) publish(userID, event string, data any) {
	if s.realtimeURL == "" || userID == "" {
		return
	}
	payload, err := json.Marshal(gin.H{"userId": userID, "event": event, "data": data})
	if err != nil {
		return
	}
	go func() {
		req, err := http.NewRequest(http.MethodPost, s.realtimeURL+"/internal/publish", bytes.NewReader(payload))
		if err != nil {
			return
		}
		req.Header.Set("Content-Type", "application/json")
		if s.realtimeSecret != "" {
			req.Header.Set("X-Realtime-Secret", s.realtimeSecret)
		}
		resp, err := s.httpClient.Do(req)
		if err == nil {
			resp.Body.Close()
		}
	}()
}
