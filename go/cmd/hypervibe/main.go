package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/davejohnson/hypervibe/go/internal/core"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const version = "0.0.0-go.dev"

func main() {
	code, err := run(context.Background(), os.Args[1:], os.Stdin, os.Stdout)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
	}
	os.Exit(code)
}

func run(ctx context.Context, args []string, in io.Reader, out io.Writer) (int, error) {
	var commands []core.ReadCommand
	names := make(map[string]bool)
	for _, build := range []func() (core.ReadCommand, error){core.Inspect, core.Spec} {
		cmd, err := build()
		if err != nil {
			return 1, fmt.Errorf("prepare read command: %w", err)
		}
		if names[cmd.Name] {
			return 1, fmt.Errorf("duplicate command %q", cmd.Name)
		}
		names[cmd.Name] = true
		commands = append(commands, cmd)
	}
	if len(args) == 0 || len(args) == 1 && args[0] == "mcp" {
		if err := serve(ctx, commands); err != nil {
			return 1, fmt.Errorf("serve MCP: %w", err)
		}
		return 0, nil
	}
	if len(args) == 1 && args[0] == "--version" {
		return printLine(out, version)
	}
	help := "Hypervibe " + version
	for _, cmd := range commands {
		input := "[--input -]"
		if len(cmd.Schema.Required) > 0 {
			input = "--input -"
		}
		usage := cmd.Description + "\n  hypervibe " + cmd.Name + " " + input + " [--json] [--non-interactive]"
		if args[0] == cmd.Name {
			if len(args) == 2 && args[1] == "--help" {
				return printLine(out, "Hypervibe "+version+"\n"+usage)
			}
			return runCLI(ctx, cmd, args[1:], in, out)
		}
		help += "\n" + usage
	}
	if len(args) == 1 && args[0] == "--help" {
		return printLine(out, help+"\n  hypervibe mcp")
	}
	return 2, errors.New("unknown command. Run hypervibe --help")
}

func printLine(out io.Writer, line string) (int, error) {
	if _, err := fmt.Fprintln(out, line); err != nil {
		return 1, fmt.Errorf("write output: %w", err)
	}
	return 0, nil
}

func runCLI(ctx context.Context, cmd core.ReadCommand, args []string, in io.Reader, out io.Writer) (int, error) {
	var asJSON, fromStdin bool
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--json":
			asJSON = true
		case "--non-interactive":
			// Reads never prompt.
		case "--input":
			i++
			if fromStdin || i >= len(args) || args[i] != "-" {
				return 2, errors.New("pass --input - once to read JSON from stdin")
			}
			fromStdin = true
		default:
			return 2, errors.New("unknown option. Run hypervibe --help")
		}
	}
	raw := []byte("{}")
	if fromStdin {
		const maxInput = 1 << 20
		var err error
		raw, err = io.ReadAll(io.LimitReader(in, maxInput+1))
		if err != nil {
			return 1, fmt.Errorf("read input: %w", err)
		}
		if len(raw) > maxInput {
			return 2, errors.New("command input exceeds 1 MiB")
		}
	}
	result := cmd.Execute(ctx, raw)
	if asJSON {
		if err := json.NewEncoder(out).Encode(result); err != nil {
			return 1, fmt.Errorf("write result: %w", err)
		}
	} else {
		text, err := result.Text()
		if err != nil {
			return 1, err
		}
		if code, err := printLine(out, text); err != nil {
			return code, err
		}
	}
	if !result.OK {
		return 1, nil
	}
	return 0, nil
}

func serve(ctx context.Context, commands []core.ReadCommand) error {
	server := mcp.NewServer(&mcp.Implementation{Name: "hypervibe", Version: version}, nil)
	for _, cmd := range commands {
		addReadTool(server, cmd)
	}
	return server.Run(ctx, &mcp.StdioTransport{})
}

func addReadTool(server *mcp.Server, cmd core.ReadCommand) {
	// The raw handler lets the shared decoder return the same structured
	// validation errors as the CLI, even for unrecognized arguments.
	server.AddTool(&mcp.Tool{
		Name: "hv_" + cmd.Name, Description: cmd.Description, InputSchema: cmd.Schema,
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: true},
	}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		raw := req.Params.Arguments
		if raw == nil {
			raw = []byte("{}")
		}
		result := cmd.Execute(ctx, raw)
		text, err := result.Text()
		if err != nil {
			return nil, err
		}
		return &mcp.CallToolResult{
			IsError: !result.OK, StructuredContent: result,
			Content: []mcp.Content{&mcp.TextContent{Text: text}},
		}, nil
	})
}
