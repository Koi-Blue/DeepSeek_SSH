package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func run(args []string) error {
	if len(args) == 0 {
		args = []string{"serve"}
	}
	db := store{path: envOr("DSH_RELAY_STATE", "state.json")}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	switch args[0] {
	case "serve":
		if err := parseFlags(flags, args[1:]); err != nil {
			return err
		}
		return serve(db)
	case "provision":
		username := flags.String("username", "", "new account name")
		name := flags.String("desktop-name", "Desktop", "name of the DSH host")
		output := flags.String("output", "", "new private file for the credentials")
		if err := parseFlags(flags, args[1:]); err != nil {
			return err
		}
		if *username == "" || *output == "" || len(*name) < 1 || len(*name) > 120 {
			return errors.New("provide --username and --output with a valid --desktop-name")
		}
		return saveSecrets(*output, func(save func(any) error) error {
			return db.provision(*username, *name, func(result provisionResult) error { return save(result) })
		})
	case "code":
		desktop := flags.String("desktop-id", "", "registered desktop ID")
		lifetime := flags.Duration("ttl", 30*time.Minute, "pairing code lifetime (maximum 24h)")
		output := flags.String("output", "", "new private file for the code")
		if err := parseFlags(flags, args[1:]); err != nil {
			return err
		}
		if *desktop == "" || *output == "" || *lifetime <= 0 || *lifetime > 24*time.Hour {
			return errors.New("provide --desktop-id, --output and a valid --ttl")
		}
		return saveSecrets(*output, func(save func(any) error) error {
			return db.issueCode(*desktop, *lifetime, func(result codeResult) error { return save(result) })
		})
	case "devices":
		if err := parseFlags(flags, args[1:]); err != nil {
			return err
		}
		return db.access(false, func(current *state) error {
			for _, entry := range current.Devices {
				fmt.Printf("%s\t%s\t%s\t%s\t%q\n", entry.ID, entry.Role, entry.Username, entry.DesktopID, entry.Name)
			}
			return nil
		})
	case "revoke":
		phone := flags.String("phone-id", "", "registered phone ID")
		pc := flags.String("pc-id", "", "registered PC controller ID")
		if err := parseFlags(flags, args[1:]); err != nil {
			return err
		}
		if (*phone == "") == (*pc == "") {
			return errors.New("provide exactly one of --phone-id or --pc-id")
		}
		role, id := "phone", *phone
		if *pc != "" {
			role, id = "pc", *pc
		}
		if err := db.revoke(role, id); errors.Is(err, errCredentials) {
			return fmt.Errorf("%s was not found", role)
		} else {
			return err
		}
	default:
		return errors.New("usage: dsh-relay {serve|provision|code|devices|revoke}")
	}
}

func parseFlags(flags *flag.FlagSet, args []string) error {
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() > 0 {
		return errors.New("unexpected CLI arguments")
	}
	return nil
}

func saveSecrets(path string, transaction func(func(any) error) error) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer file.Close()
	err = transaction(func(result any) error {
		if err := json.NewEncoder(file).Encode(result); err != nil {
			return err
		}
		return file.Sync()
	})
	if err != nil {
		_ = file.Close()
		_ = os.Remove(path)
	}
	return err
}

func serve(db store) error {
	if err := db.access(false, func(*state) error { return nil }); err != nil {
		return err
	}
	port, err := strconv.Atoi(envOr("DSH_RELAY_PORT", "8787"))
	if err != nil || port < 1 || port > 65535 {
		return errors.New("DSH_RELAY_PORT must be a valid TCP port")
	}
	impl := newRelay(db)
	impl.web, err = newInviteWeb(db)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go impl.maintain(ctx)
	server := &http.Server{
		Addr:    net.JoinHostPort(envOr("DSH_RELAY_HOST", "127.0.0.1"), strconv.Itoa(port)),
		Handler: impl.routes(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 12 * time.Second,
		WriteTimeout: 12 * time.Second, IdleTimeout: 25 * time.Second, MaxHeaderBytes: 16 * 1024,
		BaseContext: func(net.Listener) context.Context { return ctx },
	}
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx)
	}()
	log.Printf("dsh-relay listening on %s", server.Addr)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
