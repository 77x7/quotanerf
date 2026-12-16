package main

import (
	"context"
	"os"
	"syscall"
	"testing"
)

func TestBackgroundCommandHasNoConsole(t *testing.T) {
	if os.Getenv("QN_CONSOLE_CHECK") == "child" {
		window, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetConsoleWindow").Call()
		if window != 0 {
			t.Fatal("background child has a console window")
		}
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := backgroundCommand(context.Background(), exe, "-test.run=^TestBackgroundCommandHasNoConsole$")
	cmd.Env = append(os.Environ(), "QN_CONSOLE_CHECK=child")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
}
