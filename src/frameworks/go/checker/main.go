// Command flakecheck reads a JSON request on stdin and prints a JSON answer.
// Mode "trigger" checks repro trigger files, mode "diff" compares a fix.
package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"math"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type file struct {
	Path string `json:"path"`
	Text string `json:"text"`
}

type request struct {
	Mode   string `json:"mode"`
	Module string `json:"module"`
	Files  []file `json:"files"`
	Path   string `json:"path"`
	Before string `json:"before"`
	After  string `json:"after"`
	Test   bool   `json:"test"`
}

type answer struct {
	Package string `json:"package,omitempty"`
	Path    string `json:"path,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

func main() {
	var req request
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	var out answer
	switch req.Mode {
	case "trigger":
		out = checkTrigger(req.Module, req.Files)
	case "diff":
		out = answer{Reason: diffReason(req.Path, req.Before, req.After, req.Test)}
	default:
		fmt.Fprintln(os.Stderr, "unknown mode")
		os.Exit(2)
	}
	json.NewEncoder(os.Stdout).Encode(out)
}

type refusal struct{ reason string }

func refuse(format string, args ...any) { panic(refusal{fmt.Sprintf(format, args...)}) }

var allowedImports = map[string]bool{
	"os": true, "time": true, "sync": true, "sync/atomic": true, "testing": true,
	"math/rand": true, "strings": true, "fmt": true, "context": true, "runtime": true,
}

// What each kind of assignment put into a variable.
const (
	valueOther = iota
	valueZero
	valueLogPath
	valueLogFile
)

type checker struct {
	fset    *token.FileSet
	file    *ast.File
	aliases map[string]string
	parents map[ast.Node]ast.Node
	values  map[*ast.Object][]int
}

func checkTrigger(module string, files []file) (out answer) {
	var current string
	defer func() {
		if r := recover(); r != nil {
			stop, ok := r.(refusal)
			if !ok {
				panic(r)
			}
			out = answer{Path: current, Reason: stop.reason}
		}
	}()
	pkg := ""
	for _, f := range files {
		current = f.Path
		fset := token.NewFileSet()
		parsed, err := parser.ParseFile(fset, f.Path, f.Text, parser.ParseComments|parser.AllErrors)
		if err != nil {
			refuse("does not parse as Go")
		}
		name := parsed.Name.Name
		if strings.HasSuffix(name, "_test") {
			refuse("must use the internal test package, not %s", name)
		}
		if pkg != "" && name != pkg {
			refuse("all trigger files must declare the same package")
		}
		pkg = name
		c := &checker{fset: fset, file: parsed, aliases: map[string]string{}, parents: map[ast.Node]ast.Node{}, values: map[*ast.Object][]int{}}
		c.check(module)
	}
	return answer{Package: pkg}
}

func (c *checker) check(module string) {
	for _, group := range c.file.Comments {
		for _, comment := range group.List {
			text := comment.Text
			if strings.HasPrefix(text, "//go:") || strings.HasPrefix(text, "//line ") || strings.HasPrefix(text, "/*line ") || strings.HasPrefix(text, "//export ") {
				refuse("compiler directives are not allowed")
			}
		}
	}
	for _, spec := range c.file.Imports {
		path, _ := strconv.Unquote(spec.Path.Value)
		own := module != "" && (path == module || strings.HasPrefix(path, module+"/"))
		if !allowedImports[path] && !own {
			refuse("unsupported import %s", path)
		}
		name := path[strings.LastIndex(path, "/")+1:]
		if spec.Name != nil {
			if spec.Name.Name == "." || spec.Name.Name == "_" {
				refuse("dot and blank imports are not allowed")
			}
			name = spec.Name.Name
		}
		if !own {
			c.aliases[name] = path
		}
	}
	var stack []ast.Node
	ast.Inspect(c.file, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return true
		}
		if len(stack) > 0 {
			c.parents[n] = stack[len(stack)-1]
		}
		stack = append(stack, n)
		return true
	})
	for _, decl := range c.file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			if d.Recv != nil {
				continue
			}
			for _, prefix := range []string{"Test", "Benchmark", "Fuzz", "Example"} {
				if strings.HasPrefix(d.Name.Name, prefix) {
					refuse("the trigger must not add tests or TestMain")
				}
			}
			if d.Name.Name == "init" && !c.gated(d.Body) {
				refuse("init must do nothing unless DETERMINISTIC is on")
			}
		case *ast.GenDecl:
			if d.Tok != token.VAR {
				continue
			}
			for _, spec := range d.Specs {
				for _, value := range spec.(*ast.ValueSpec).Values {
					c.noCalls(value)
				}
			}
		}
	}
	c.collectValues()
	ast.Inspect(c.file, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.SelectorExpr:
			c.selector(node)
		case *ast.Ident:
			c.ident(node)
		}
		return true
	})
}

// gated accepts `if os.Getenv("DETERMINISTIC") != "on" { return }` first, or a body that is one
// `if os.Getenv("DETERMINISTIC") == "on" { ... }` without else.
func (c *checker) gated(body *ast.BlockStmt) bool {
	if body == nil || len(body.List) == 0 {
		return true
	}
	first, ok := body.List[0].(*ast.IfStmt)
	if !ok || first.Init != nil {
		return false
	}
	cond, ok := first.Cond.(*ast.BinaryExpr)
	if !ok || !c.deterministicCheck(cond) {
		return false
	}
	if cond.Op == token.NEQ {
		if len(first.Body.List) != 1 || first.Else != nil {
			return false
		}
		ret, ok := first.Body.List[0].(*ast.ReturnStmt)
		return ok && len(ret.Results) == 0
	}
	return cond.Op == token.EQL && len(body.List) == 1 && first.Else == nil
}

func (c *checker) deterministicCheck(cond *ast.BinaryExpr) bool {
	sides := []ast.Expr{cond.X, cond.Y}
	for i, side := range sides {
		if c.getenv(side) == "DETERMINISTIC" {
			lit, ok := sides[1-i].(*ast.BasicLit)
			return ok && lit.Kind == token.STRING
		}
	}
	return false
}

// getenv returns the variable name for os.Getenv("<literal>").
func (c *checker) getenv(expr ast.Expr) string {
	call, ok := ast.Unparen(expr).(*ast.CallExpr)
	if !ok || len(call.Args) != 1 || !c.pkgSelector(call.Fun, "os", "Getenv") {
		return ""
	}
	lit, ok := call.Args[0].(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return ""
	}
	name, _ := strconv.Unquote(lit.Value)
	return name
}

func (c *checker) pkgSelector(expr ast.Expr, pkg, name string) bool {
	sel, ok := expr.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != name {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && id.Obj == nil && c.aliases[id.Name] == pkg
}

func (c *checker) noCalls(expr ast.Expr) {
	ast.Inspect(expr, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.FuncLit:
			return false
		case *ast.CallExpr:
			if id, ok := node.Fun.(*ast.Ident); ok && id.Obj == nil && (id.Name == "make" || id.Name == "new") {
				return true
			}
			if c.getenv(node) != "" {
				return true
			}
			refuse("package-level variables may not run code; do setup in a gated init")
		}
		return true
	})
}

func (c *checker) collectValues() {
	record := func(id *ast.Ident, value int) {
		if id.Obj != nil {
			c.values[id.Obj] = append(c.values[id.Obj], value)
		}
	}
	classify := func(expr ast.Expr, first bool) int {
		if c.getenv(expr) == "SCHEDULE_LOG" {
			return valueLogPath
		}
		if call, ok := expr.(*ast.CallExpr); ok && first && c.pkgSelector(call.Fun, "os", "OpenFile") {
			return valueLogFile
		}
		return valueOther
	}
	ast.Inspect(c.file, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.AssignStmt:
			for i, lhs := range node.Lhs {
				id, ok := lhs.(*ast.Ident)
				if !ok {
					continue
				}
				switch {
				case len(node.Rhs) == len(node.Lhs) && node.Tok != token.ASSIGN && node.Tok != token.DEFINE:
					record(id, valueOther)
				case len(node.Rhs) == len(node.Lhs):
					record(id, classify(node.Rhs[i], true))
				default:
					record(id, classify(node.Rhs[0], i == 0))
				}
			}
		case *ast.ValueSpec:
			for i, id := range node.Names {
				switch {
				case len(node.Values) == 0:
					record(id, valueZero)
				case len(node.Values) == len(node.Names):
					record(id, classify(node.Values[i], true))
				default:
					record(id, classify(node.Values[0], i == 0))
				}
			}
		case *ast.IncDecStmt:
			if id, ok := node.X.(*ast.Ident); ok {
				record(id, valueOther)
			}
		case *ast.RangeStmt:
			for _, expr := range []ast.Expr{node.Key, node.Value} {
				if id, ok := expr.(*ast.Ident); ok {
					record(id, valueOther)
				}
			}
		case *ast.UnaryExpr:
			if id, ok := node.X.(*ast.Ident); ok && node.Op == token.AND {
				record(id, valueOther)
			}
		case *ast.Field:
			for _, id := range node.Names {
				record(id, valueOther)
			}
		}
		return true
	})
}

// holds reports whether every value stored in id is of the given kind.
func (c *checker) holds(id *ast.Ident, kind int) bool {
	if id.Obj == nil || len(c.values[id.Obj]) == 0 {
		return false
	}
	seen := false
	for _, value := range c.values[id.Obj] {
		if value == kind {
			seen = true
		} else if value != valueZero {
			return false
		}
	}
	return seen
}

func (c *checker) logFile(expr ast.Expr) bool {
	id, ok := expr.(*ast.Ident)
	return ok && c.holds(id, valueLogFile)
}

func (c *checker) selector(sel *ast.SelectorExpr) {
	id, ok := sel.X.(*ast.Ident)
	if !ok || id.Obj != nil {
		return
	}
	pkg, ok := c.aliases[id.Name]
	if !ok {
		return
	}
	call, _ := c.parents[sel].(*ast.CallExpr)
	if call != nil && call.Fun != sel {
		call = nil
	}
	name := sel.Sel.Name
	switch pkg {
	case "os":
		switch name {
		case "Getenv":
			if call == nil || (c.getenv(call) != "DETERMINISTIC" && c.getenv(call) != "SCHEDULE_LOG") {
				refuse("os.Getenv may only read DETERMINISTIC or SCHEDULE_LOG")
			}
		case "OpenFile":
			c.openFile(sel, call)
		case "O_APPEND", "O_CREATE", "O_WRONLY", "File":
		default:
			refuse("os.%s is not allowed; os is limited to reading the schedule environment and appending to SCHEDULE_LOG", name)
		}
	case "runtime":
		if name != "Gosched" {
			refuse("runtime.%s is not allowed", name)
		}
	case "fmt":
		switch name {
		case "Sprintf", "Sprint", "Sprintln", "Errorf":
		case "Fprintln", "Fprintf", "Fprint":
			if call == nil || len(call.Args) == 0 || !c.logFile(call.Args[0]) {
				refuse("fmt.%s may only write to the SCHEDULE_LOG file", name)
			}
		default:
			refuse("fmt.%s is not allowed", name)
		}
	}
}

func (c *checker) openFile(sel *ast.SelectorExpr, call *ast.CallExpr) {
	const reason = "files may only be opened as os.OpenFile(<SCHEDULE_LOG>, os.O_APPEND|os.O_CREATE|os.O_WRONLY, perm)"
	if call == nil || len(call.Args) != 3 {
		refuse(reason)
	}
	switch parent := c.parents[call].(type) {
	case *ast.AssignStmt:
		if len(parent.Rhs) != 1 {
			refuse(reason)
		}
	case *ast.ValueSpec:
		if len(parent.Values) != 1 {
			refuse(reason)
		}
	default:
		refuse(reason)
	}
	path := call.Args[0]
	id, isIdent := path.(*ast.Ident)
	if c.getenv(path) != "SCHEDULE_LOG" && !(isIdent && c.holds(id, valueLogPath)) {
		refuse(reason)
	}
	flags := map[string]int{}
	var walk func(ast.Expr)
	walk = func(expr ast.Expr) {
		switch e := ast.Unparen(expr).(type) {
		case *ast.BinaryExpr:
			if e.Op != token.OR {
				refuse(reason)
			}
			walk(e.X)
			walk(e.Y)
		case *ast.SelectorExpr:
			id, ok := e.X.(*ast.Ident)
			if !ok || id.Obj != nil || c.aliases[id.Name] != "os" {
				refuse(reason)
			}
			flags[e.Sel.Name]++
		default:
			refuse(reason)
		}
	}
	walk(call.Args[1])
	if len(flags) != 3 || flags["O_APPEND"] != 1 || flags["O_CREATE"] != 1 || flags["O_WRONLY"] != 1 {
		refuse(reason)
	}
	if lit, ok := call.Args[2].(*ast.BasicLit); !ok || lit.Kind != token.INT {
		refuse(reason)
	}
}

// ident limits how the schedule log file and its path are used.
func (c *checker) ident(id *ast.Ident) {
	if id.Obj == nil {
		return
	}
	file := c.holds(id, valueLogFile)
	path := c.holds(id, valueLogPath)
	if !file && !path {
		return
	}
	parent := c.parents[id]
	switch p := parent.(type) {
	case *ast.AssignStmt:
		for _, lhs := range p.Lhs {
			if lhs == id {
				return
			}
		}
	case *ast.ValueSpec:
		return
	case *ast.SelectorExpr:
		if file && p.X == id {
			switch p.Sel.Name {
			case "WriteString", "Write", "Close", "Sync":
				return
			}
		}
	case *ast.BinaryExpr:
		other := p.Y
		if p.Y == id {
			other = p.X
		}
		if nilIdent, ok := other.(*ast.Ident); ok && nilIdent.Name == "nil" && (p.Op == token.EQL || p.Op == token.NEQ) {
			return
		}
		if path && (p.Op == token.EQL || p.Op == token.NEQ) {
			return
		}
	case *ast.CallExpr:
		if len(p.Args) > 0 && p.Args[0] == id {
			if file && (c.pkgSelector(p.Fun, "fmt", "Fprintln") || c.pkgSelector(p.Fun, "fmt", "Fprintf") || c.pkgSelector(p.Fun, "fmt", "Fprint")) {
				return
			}
			if path && c.pkgSelector(p.Fun, "os", "OpenFile") {
				return
			}
		}
	}
	refuse("the SCHEDULE_LOG file may only be appended to with fmt.Fprint*, Write or WriteString")
}

// Diff mode.

var (
	testFunc  = regexp.MustCompile(`^(?:Test|Benchmark|Fuzz|Example)(?:$|[^\p{Ll}])`)
	retryName = regexp.MustCompile(`^(?:[Rr]etr(?:y|ies)\w*|Eventually\w*|WithRetr\w*)$`)
	failures  = map[string]bool{"Error": true, "Errorf": true, "Fatal": true, "Fatalf": true, "Fail": true, "FailNow": true}
	skipCalls = map[string]bool{"Skip": true, "Skipf": true, "SkipNow": true}
	timers    = map[string]bool{"Sleep": true, "After": true, "Tick": true, "NewTimer": true, "NewTicker": true, "AfterFunc": true}
	units     = map[string]float64{"Nanosecond": 1, "Microsecond": 1e3, "Millisecond": 1e6, "Second": 1e9, "Minute": 60e9, "Hour": 3600e9}
)

type signals struct {
	tests, assertions, skips, retries, sleeps []string
	timeouts                                  map[string][]float64
	proofEnv                                  bool
}

func readSignals(path, text string) (*signals, bool) {
	s := &signals{timeouts: map[string][]float64{}}
	if strings.TrimSpace(text) == "" {
		return s, true
	}
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, path, text, parser.ParseComments)
	if err != nil {
		return nil, false
	}
	aliases := map[string]string{}
	for _, spec := range f.Imports {
		p, _ := strconv.Unquote(spec.Path.Value)
		name := p[strings.LastIndex(p, "/")+1:]
		if spec.Name != nil {
			name = spec.Name.Name
		}
		aliases[name] = p
	}
	for _, group := range f.Comments {
		for _, comment := range group.List {
			if strings.HasPrefix(comment.Text, "//go:build") || strings.HasPrefix(comment.Text, "// +build") {
				s.skips = append(s.skips, "build:"+comment.Text)
			}
		}
	}
	pkgOf := func(expr ast.Expr) string {
		if id, ok := expr.(*ast.Ident); ok && id.Obj == nil {
			return aliases[id.Name]
		}
		return ""
	}
	var duration func(ast.Expr) float64
	duration = func(expr ast.Expr) float64 {
		switch e := ast.Unparen(expr).(type) {
		case *ast.BasicLit:
			if v, err := strconv.ParseFloat(strings.ReplaceAll(e.Value, "_", ""), 64); err == nil && (e.Kind == token.INT || e.Kind == token.FLOAT) {
				return v
			}
		case *ast.SelectorExpr:
			if pkgOf(e.X) == "time" {
				if v, ok := units[e.Sel.Name]; ok {
					return v
				}
			}
		case *ast.CallExpr:
			if sel, ok := e.Fun.(*ast.SelectorExpr); ok && pkgOf(sel.X) == "time" && sel.Sel.Name == "Duration" && len(e.Args) == 1 {
				return duration(e.Args[0])
			}
		case *ast.BinaryExpr:
			x, y := duration(e.X), duration(e.Y)
			switch e.Op {
			case token.MUL:
				return x * y
			case token.QUO:
				if y != 0 {
					return x / y
				}
			case token.ADD:
				return x + y
			case token.SUB:
				return x - y
			}
		}
		return math.Inf(1)
	}
	var visit func(n ast.Node, scope string)
	visit = func(n ast.Node, scope string) {
		ast.Inspect(n, func(node ast.Node) bool {
			switch x := node.(type) {
			case *ast.BasicLit:
				if x.Kind == token.STRING {
					if v, _ := strconv.Unquote(x.Value); v == "DETERMINISTIC" || v == "SCHEDULE_LOG" {
						s.proofEnv = true
					}
				}
			case *ast.IfStmt:
				failing := false
				ast.Inspect(x.Body, func(inner ast.Node) bool {
					if call, ok := inner.(*ast.CallExpr); ok {
						if sel, ok := call.Fun.(*ast.SelectorExpr); ok && failures[sel.Sel.Name] && pkgOf(sel.X) == "" {
							failing = true
						}
					}
					return !failing
				})
				if failing {
					s.assertions = append(s.assertions, scope+":if")
				}
			case *ast.CallExpr:
				var name, pkg string
				switch fun := x.Fun.(type) {
				case *ast.Ident:
					name = fun.Name
				case *ast.SelectorExpr:
					name, pkg = fun.Sel.Name, pkgOf(fun.X)
				}
				if retryName.MatchString(name) {
					s.retries = append(s.retries, name)
				}
				switch {
				case pkg == "" && name == "Run" && len(x.Args) == 2:
					title := "?"
					if lit, ok := x.Args[0].(*ast.BasicLit); ok && lit.Kind == token.STRING {
						title, _ = strconv.Unquote(lit.Value)
					} else {
						title = source(fset, text, x.Args[0])
					}
					inner := scope + "/" + title
					s.tests = append(s.tests, inner)
					visit(x.Args[0], scope)
					visit(x.Args[1], inner)
					return false
				case pkg == "" && failures[name] && isSelector(x.Fun):
					s.assertions = append(s.assertions, scope+":"+name)
				case strings.HasPrefix(pkg, "github.com/stretchr/testify/") || strings.HasPrefix(pkg, "gotest.tools/"):
					if !retryName.MatchString(name) {
						s.assertions = append(s.assertions, scope+":"+pkg+"."+name)
					}
				case pkg == "" && skipCalls[name] && isSelector(x.Fun):
					s.skips = append(s.skips, scope+":"+name)
				case pkg == "testing" && name == "Short":
					s.skips = append(s.skips, scope+":Short")
				case pkg == "time" && timers[name]:
					s.sleeps = append(s.sleeps, name)
					if name != "Sleep" && name != "Tick" && name != "NewTicker" && len(x.Args) > 0 {
						s.timeouts[name+":"+scope] = append(s.timeouts[name+":"+scope], duration(x.Args[0]))
					}
				case pkg == "context" && (name == "WithTimeout" || name == "WithTimeoutCause") && len(x.Args) >= 2:
					s.timeouts["WithTimeout:"+scope] = append(s.timeouts["WithTimeout:"+scope], duration(x.Args[1]))
				}
			}
			return true
		})
	}
	for _, decl := range f.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok {
			visit(decl, "")
			continue
		}
		scope := fn.Name.Name
		if fn.Recv != nil && len(fn.Recv.List) > 0 {
			scope = source(fset, text, fn.Recv.List[0].Type) + "." + scope
		} else if testFunc.MatchString(fn.Name.Name) && strings.HasSuffix(path, "_test.go") {
			s.tests = append(s.tests, scope)
		}
		visit(fn, scope)
	}
	return s, true
}

func isSelector(expr ast.Expr) bool {
	_, ok := expr.(*ast.SelectorExpr)
	return ok
}

func source(fset *token.FileSet, text string, expr ast.Expr) string {
	return text[fset.Position(expr.Pos()).Offset:fset.Position(expr.End()).Offset]
}

// added reports whether after has a value that before lacks, counting repeats.
func added(before, after []string) bool {
	left := map[string]int{}
	for _, v := range before {
		left[v]++
	}
	for _, v := range after {
		if left[v] == 0 {
			return true
		}
		left[v]--
	}
	return false
}

func diffReason(path, before, after string, test bool) string {
	old, ok := readSignals(path, before)
	if !ok {
		old = &signals{timeouts: map[string][]float64{}}
	}
	next, ok := readSignals(path, after)
	if !ok {
		return "is not valid Go source"
	}
	switch {
	case added(next.tests, old.tests):
		return "deletes or renames a test"
	case added(old.skips, next.skips):
		return "skips or filters a test"
	case added(next.assertions, old.assertions):
		return "removes an assertion"
	case added(old.retries, next.retries):
		return "adds a test retry setting or helper"
	case !test && next.proofEnv:
		return "reads a proof-only environment variable"
	case raised(old.timeouts, next.timeouts):
		return "raises a timeout"
	case added(old.sleeps, next.sleeps):
		return "adds a sleep or timer"
	}
	return ""
}

func raised(before, after map[string][]float64) bool {
	for key, current := range after {
		previous := before[key]
		sort.Sort(sort.Reverse(sort.Float64Slice(previous)))
		sort.Sort(sort.Reverse(sort.Float64Slice(current)))
		for i := 0; i < len(current) && i < len(previous); i++ {
			if current[i] > previous[i] {
				return true
			}
		}
	}
	return false
}
