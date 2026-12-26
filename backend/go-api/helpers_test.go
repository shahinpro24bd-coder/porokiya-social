package main

import "testing"

func TestValidUsername(t *testing.T) {
	for _, ok := range []string{"shahin_alom87", "nafijrahaman", "a.b_c"} {
		if !validUsername(ok) {
			t.Errorf("expected %q valid", ok)
		}
	}
	for _, bad := range []string{"ab", ".abc", "abc.", "a b", "a-b", ""} {
		if validUsername(bad) {
			t.Errorf("expected %q invalid", bad)
		}
	}
}

func TestHashTokenStableAndNotPlain(t *testing.T) {
	if hashToken("abc") != hashToken("abc") {
		t.Fatal("hash not stable")
	}
	if hashToken("abc") == "abc" || len(hashToken("abc")) != 64 {
		t.Fatal("hash shape wrong")
	}
}

func TestNewIDUnique(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 1000; i++ {
		id := newID()
		if len(id) != 32 || seen[id] {
			t.Fatalf("bad/duplicate id %q", id)
		}
		seen[id] = true
	}
}
