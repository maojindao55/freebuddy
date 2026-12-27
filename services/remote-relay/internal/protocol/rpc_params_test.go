package protocol

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"
)

func TestValidateRPCRequestParams_AllMethods(t *testing.T) {
	valid := map[string]string{
		"host.status":            `{}`,
		"sync.snapshot":          `{"conversationLimit":100}`,
		"project.list":           `{"cursor":"next","limit":1}`,
		"agent.list":             `{"projectId":"project_1","cursor":"next","limit":100}`,
		"conversation.list":      `{"projectId":"project_1","cursor":"next","limit":100}`,
		"conversation.get":       `{"conversationId":"conversation_1"}`,
		"message.list":           `{"conversationId":"conversation_1","cursor":"next","limit":100}`,
		"task.list":              `{"projectId":"project_1","conversationId":"conversation_1","cursor":"next","limit":100}`,
		"task.readLog":           `{"taskId":"task_1","cursor":"next","limit":100}`,
		"workflow.list":          `{"cursor":"next","limit":100}`,
		"workflow.get":           `{"workflowId":"workflow_1"}`,
		"delegation.list":        `{"cursor":"next","limit":100}`,
		"delegation.get":         `{"delegationId":"delegation_1"}`,
		"usage.summary":          `{}`,
		"brief.list":             `{"limit":30}`,
		"brief.get":              `{"localDate":"2026-12-10"}`,
		"brief.generate":         `{"localDate":"2026-12-10","force":true}`,
		"butler.overview":        `{}`,
		"butler.inbox.list":      `{"status":"pending","limit":20}`,
		"butler.dispatch.list":   `{"status":"all","limit":20}`,
		"butler.worktree.inspect": `{"dispatchId":"dispatch_1"}`,
		"butler.memory.list":     `{"category":"preference","limit":50}`,
		"butler.session.ensure":  `{"botId":"cli-butlerbuddy","createNew":false}`,
		"butler.inbox.resolve":   `{"id":"inbox_1","action":"approve","executeAction":true,"note":"ok"}`,
		"butler.dispatch.cancel": `{"dispatchId":"dispatch_1"}`,
		"butler.worktree.apply":  `{"dispatchId":"dispatch_1","cleanup":true}`,
		"butler.worktree.cleanup": `{"dispatchId":"dispatch_1"}`,
		"butler.memory.upsert":   `{"id":"mem_1","category":"project","title":"Style","content":"Use TS","pinned":true,"enabled":true}`,
		"butler.memory.delete":   `{"id":"mem_1"}`,
		"butler.settings.set":    `{"runtimeKey":"codex-acp","replyMode":"attention_only","quietHoursEnabled":true,"quietHoursStart":"23:00","quietHoursEnd":"08:00"}`,
		"scheduledSend.list":     `{"conversationId":"conversation_1"}`,
		"scheduledSend.set":      `{"conversationId":"conversation_1","content":"hello later","triggerKind":"delay","delayMs":900000}`,
		"scheduledSend.cancel":   `{"conversationId":"conversation_1","taskId":"task_1"}`,
		"scheduledSend.sendNow":  `{"conversationId":"conversation_1","taskId":"task_1"}`,
		"attachment.transfer":    `{"direction":"download","transferId":"xfer_1","transferToken":"tok_0123456789abcdef0123456789abcdef","attachmentId":"att_1"}`,
		"conversation.create":    `{"projectId":"project_1","title":"Title","agentId":"agent_1"}`,
		"conversation.models":    `{"conversationId":"conversation_1"}`,
		"conversation.digest":    `{"conversationId":"conversation_1"}`,
		"conversation.yearSummary": `{"year":2026,"asOf":"2026-12-26T12:00:00.000Z","timeZone":"Asia/Shanghai"}`,
		"conversation.setModel":  `{"conversationId":"conversation_1","modelId":"model_1"}`,
		"conversation.rename":    `{"conversationId":"conversation_1","title":"Title"}`,
		"conversation.archive":   `{"conversationId":"conversation_1"}`,
		"conversation.delete":    `{"conversationId":"conversation_1"}`,
		"conversation.send":      `{"conversationId":"conversation_1","content":"hello"}`,
		"conversation.markRead":  `{"conversationId":"conversation_1"}`,
		"run.stop":               `{"runId":"run_1"}`,
		"permission.respond":     `{"decisionId":"decision_1","allow":true}`,
		"authentication.respond": `{"decisionId":"decision_1","allow":false}`,
		"workflow.start":         `{"workflowId":"workflow_1","conversationId":"conversation_1"}`,
		"workflow.stop":          `{"workflowId":"workflow_1"}`,
		"delegation.start":       `{"teamId":"team_1","conversationId":"conversation_1","prompt":"work"}`,
		"delegation.stop":        `{"delegationId":"delegation_1"}`,
		"terminal.create":        `{"projectId":"project_1","cols":20,"rows":5}`,
		"terminal.input":         `{"terminalId":"terminal_1","data":""}`,
		"terminal.resize":        `{"terminalId":"terminal_1","cols":300,"rows":100}`,
		"terminal.snapshot":      `{"terminalId":"terminal_1"}`,
		"terminal.close":         `{"terminalId":"terminal_1"}`,
	}

	if len(valid) != len(ReadMethods)+len(WriteMethods) {
		t.Fatalf("valid params table has %d methods, registry has %d", len(valid), len(ReadMethods)+len(WriteMethods))
	}

	for method, params := range valid {
		t.Run(method, func(t *testing.T) {
			if err := ValidateRPCRequestParams(method, json.RawMessage(params)); err != nil {
				t.Fatalf("valid params rejected: %v", err)
			}

			env := rpcRequestEnvelopeForTest(t, method, params)
			if err := ValidateEnvelope(env); err != nil {
				t.Fatalf("ValidateEnvelope rejected valid params: %v", err)
			}
			encoded, err := json.Marshal(env)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := DecodeEnvelope(encoded); err != nil {
				t.Fatalf("DecodeEnvelope rejected valid params: %v", err)
			}
		})
	}
}

func TestValidateRPCRequestParams_RejectsSchemaViolations(t *testing.T) {
	tooLongCursor := strings.Repeat("c", 257)
	tooLongTitle := strings.Repeat("t", 201)
	tooLongContent := strings.Repeat("x", 32769)
	tooManyChunkBytes := strings.Repeat("界", 11000)
	tooLongID := strings.Repeat("a", 129)

	tests := []struct {
		name   string
		method string
		params string
	}{
		{"params null", "host.status", `null`},
		{"params array", "host.status", `[]`},
		{"unknown field", "host.status", `{"extra":true}`},
		{"forbidden cwd is unknown", "host.status", `{"cwd":"/tmp"}`},
		{"missing required", "conversation.get", `{}`},
		{"missing time zone", "conversation.yearSummary", `{"year":2026,"asOf":"2026-12-28T00:00:00.000Z"}`},
		{"out of range year", "conversation.yearSummary", `{"year":1999,"asOf":"2026-12-28T00:00:00.000Z","timeZone":"UTC"}`},
		{"invalid cutoff", "conversation.yearSummary", `{"year":2026,"asOf":"today","timeZone":"UTC"}`},
		{"unscoped query", "conversation.yearSummary", `{"year":2026,"asOf":"2026-12-28T00:00:00.000Z","timeZone":"UTC","owner":"other"}`},
		{"required null", "conversation.get", `{"conversationId":null}`},
		{"optional null", "project.list", `{"cursor":null}`},
		{"wrong string type", "conversation.get", `{"conversationId":1}`},
		{"remote id pattern", "conversation.get", `{"conversationId":"bad id"}`},
		{"remote id leading dot", "conversation.get", `{"conversationId":".hidden"}`},
		{"remote id dotdot", "conversation.get", `{"conversationId":".."}`},
		{"remote id leading colon", "conversation.get", `{"conversationId":":colon"}`},
		{"remote id too long", "conversation.get", fmt.Sprintf(`{"conversationId":%q}`, tooLongID)},
		{"cursor empty", "project.list", `{"cursor":""}`},
		{"cursor too long", "project.list", fmt.Sprintf(`{"cursor":%q}`, tooLongCursor)},
		{"limit too small", "project.list", `{"limit":0}`},
		{"limit too large", "project.list", `{"limit":101}`},
		{"limit non integer", "project.list", `{"limit":1.5}`},
		{"limit wrong type", "project.list", `{"limit":"1"}`},
		{"title empty", "conversation.rename", `{"conversationId":"conversation_1","title":""}`},
		{"title too long", "conversation.rename", fmt.Sprintf(`{"conversationId":"conversation_1","title":%q}`, tooLongTitle)},
		{"content empty", "conversation.send", `{"conversationId":"conversation_1","content":""}`},
		{"content too long", "conversation.send", fmt.Sprintf(`{"conversationId":"conversation_1","content":%q}`, tooLongContent)},
		{"attachmentIds empty array", "conversation.send", `{"conversationId":"conversation_1","content":"hi","attachmentIds":[]}`},
		{"attachmentIds duplicate", "conversation.send", `{"conversationId":"conversation_1","content":"hi","attachmentIds":["att_1","att_1"]}`},
		{"attachmentIds bad id", "conversation.send", `{"conversationId":"conversation_1","content":"hi","attachmentIds":["bad id"]}`},
		{"attachment.transfer bad direction", "attachment.transfer", `{"direction":"sideways","transferId":"xfer_1","transferToken":"tok_0123456789abcdef0123456789abcdef"}`},
		{"attachment.transfer upload with attachmentId", "attachment.transfer", `{"direction":"upload","transferId":"xfer_1","transferToken":"tok_0123456789abcdef0123456789abcdef","name":"a.png","attachmentId":"att_1"}`},
		{"attachment.transfer download with name", "attachment.transfer", `{"direction":"download","transferId":"xfer_1","transferToken":"tok_0123456789abcdef0123456789abcdef","attachmentId":"att_1","name":"a.png"}`},
		{"prompt empty", "delegation.start", `{"teamId":"team_1","conversationId":"conversation_1","prompt":""}`},
		{"allow wrong type", "permission.respond", `{"decisionId":"decision_1","allow":"true"}`},
		{"cols too small", "terminal.create", `{"projectId":"project_1","cols":19}`},
		{"cols too large", "terminal.create", `{"projectId":"project_1","cols":301}`},
		{"cols non integer", "terminal.create", `{"projectId":"project_1","cols":20.5}`},
		{"rows too small", "terminal.create", `{"projectId":"project_1","rows":4}`},
		{"rows too large", "terminal.create", `{"projectId":"project_1","rows":101}`},
		{"chunk byte limit", "terminal.input", fmt.Sprintf(`{"terminalId":"terminal_1","data":%q}`, tooManyChunkBytes)},
		{"brief.list limit too large", "brief.list", `{"limit":31}`},
		{"brief.get invalid date", "brief.get", `{"localDate":"2026-13-40"}`},
		{"brief.generate missing localDate", "brief.generate", `{"force":true}`},
		{"brief.generate invalid date", "brief.generate", `{"localDate":"2026-12-1"}`},
		{"butler.inbox.list invalid status", "butler.inbox.list", `{"status":"unknown"}`},
		{"butler.inbox.list limit too large", "butler.inbox.list", `{"limit":51}`},
		{"butler.inbox.resolve approve missing id", "butler.inbox.resolve", `{"action":"approve"}`},
		{"butler.inbox.resolve approve null id", "butler.inbox.resolve", `{"action":"approve","id":null}`},
		{"butler.inbox.resolve invalid action", "butler.inbox.resolve", `{"action":"delete","id":"inbox_1"}`},
		{"butler.worktree.inspect missing dispatchId", "butler.worktree.inspect", `{}`},
		{"butler.memory.upsert empty title", "butler.memory.upsert", `{"title":"","content":"ok"}`},
		{"butler.settings.set invalid replyMode", "butler.settings.set", `{"replyMode":"loud"}`},
		{"butler.settings.set invalid runtime", "butler.settings.set", `{"runtimeKey":"bad key"}`},
		{"butler.settings.set invalid quietHoursStart", "butler.settings.set", `{"quietHoursStart":"25:00"}`},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if err := ValidateRPCRequestParams(tc.method, json.RawMessage(tc.params)); err == nil {
				t.Fatal("ValidateRPCRequestParams accepted invalid params")
			}

			env := rpcRequestEnvelopeForTest(t, tc.method, tc.params)
			if err := ValidateEnvelope(env); err == nil {
				t.Fatal("ValidateEnvelope accepted invalid params")
			}
			encoded, err := json.Marshal(env)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := DecodeEnvelope(encoded); err == nil {
				t.Fatal("DecodeEnvelope accepted invalid params")
			}
		})
	}
}

func TestValidateRemoteID_AllowsLeadingDashAndUnderscore(t *testing.T) {
	validIDs := []string{
		"-Qn4-xb6KuiQ4-_PdGucd",
		"_iJg-n6c_QrfEH6P2Zouy",
		"-",
		"_",
		"conv_1",
	}
	for _, candidate := range validIDs {
		if err := ValidateRemoteID(candidate); err != nil {
			t.Fatalf("ValidateRemoteID rejected %q: %v", candidate, err)
		}
	}

	invalidIDs := []string{
		".",
		"..",
		".dot",
		":colon",
		"bad id",
		"",
		strings.Repeat("a", 129),
	}
	for _, candidate := range invalidIDs {
		if err := ValidateRemoteID(candidate); err == nil {
			t.Fatalf("ValidateRemoteID accepted %q", candidate)
		}
	}

	// Verify leading -/_ IDs work in snapshot, events, and RPC requests.
	rawFrames := []string{
		`{"v":1,"type":"snapshot","id":"msg_snap_dash","hostId":"host_01","sentAt":"2026-09-01T10:00:00.000Z","seq":1,"payload":{"baseSeq":1,"host":{"hostId":"host_01","online":true,"appVersion":"0.11.18","protocolVersion":1,"remoteEnabled":true,"activeRunCount":1,"pendingDecisionCount":0,"activeTerminalCount":0,"serverTime":"2026-09-01T10:00:00.000Z"},"conversations":[{"conversationId":"-Qn4-xb6KuiQ4-_PdGucd","title":"Chat","archived":false,"updatedAt":"2026-09-01T10:00:00.000Z"}],"activeRuns":[{"runId":"DzIZS0HWM33JQixyBH_YH","conversationId":"-Qn4-xb6KuiQ4-_PdGucd","status":"running"}],"activeTasks":[{"taskId":"_iJg-n6c_QrfEH6P2Zouy","title":"Task","status":"running","conversationId":"-Qn4-xb6KuiQ4-_PdGucd","updatedAt":"2026-09-01T10:00:00.000Z"}]}}`,
		`{"v":1,"type":"event","id":"msg_ev_conv","hostId":"host_01","sentAt":"2026-09-01T10:00:00.000Z","seq":2,"payload":{"name":"conversation.updated","data":{"conversationId":"-Qn4-xb6KuiQ4-_PdGucd","title":"Chat","archived":false,"updatedAt":"2026-09-01T10:00:00.000Z"}}}`,
		`{"v":1,"type":"event","id":"msg_ev_run","hostId":"host_01","sentAt":"2026-09-01T10:00:00.000Z","seq":3,"payload":{"name":"run.started","data":{"runId":"DzIZS0HWM33JQixyBH_YH","conversationId":"-Qn4-xb6KuiQ4-_PdGucd"}}}`,
		`{"v":1,"type":"event","id":"msg_ev_task","hostId":"host_01","sentAt":"2026-09-01T10:00:00.000Z","seq":4,"payload":{"name":"task.updated","data":{"taskId":"_iJg-n6c_QrfEH6P2Zouy","title":"Task","status":"running","conversationId":"-Qn4-xb6KuiQ4-_PdGucd","updatedAt":"2026-09-01T10:00:00.000Z"}}}`,
	}
	for _, raw := range rawFrames {
		if _, err := DecodeEnvelope([]byte(raw)); err != nil {
			t.Fatalf("DecodeEnvelope rejected frame with leading -/_ ID: %v\nframe=%s", err, raw)
		}
	}

	for _, tc := range []struct {
		method string
		params string
	}{
		{"conversation.get", `{"conversationId":"-Qn4-xb6KuiQ4-_PdGucd"}`},
		{"conversation.get", `{"conversationId":"_iJg-n6c_QrfEH6P2Zouy"}`},
		{"conversation.send", `{"conversationId":"-Qn4-xb6KuiQ4-_PdGucd","content":"hello"}`},
	} {
		env := rpcRequestEnvelopeForTest(t, tc.method, tc.params)
		encoded, err := json.Marshal(env)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := DecodeEnvelope(encoded); err != nil {
			t.Fatalf("DecodeEnvelope rejected %s with %s: %v", tc.method, tc.params, err)
		}
	}
}

func TestRPCRequestParamSpecsMatchAuthority(t *testing.T) {
	root := findProtocolRootDir(t)
	common := loadSchemaDocument(t, filepath.Join(root, "common.schema.json"))

	registryData, err := os.ReadFile(filepath.Join(root, "methods", "registry.json"))
	if err != nil {
		t.Fatal(err)
	}
	var registry struct {
		Methods []struct {
			Method string `json:"method"`
			Schema string `json:"schema"`
		} `json:"methods"`
	}
	if err := json.Unmarshal(registryData, &registry); err != nil {
		t.Fatal(err)
	}

	seen := make(map[string]struct{}, len(registry.Methods))
	for _, method := range registry.Methods {
		seen[method.Method] = struct{}{}
		document := loadSchemaDocument(t, filepath.Join(root, filepath.FromSlash(method.Schema)))
		raw, ok := document.Defs[method.Method+".params"]
		if !ok {
			t.Fatalf("authority schema missing %s.params", method.Method)
		}
		resolvedRaw := resolveSchemaRaw(t, raw, common, document)
		node := decodeSchemaNode(t, resolvedRaw)

		if method.Method == "attachment.transfer" {
			assertOnlySchemaKeys(t, resolvedRaw, "oneOf")
			if len(node.OneOf) != len(attachmentTransferBranchSpecs) {
				t.Fatalf("attachment.transfer.params oneOf branch count %d != %d", len(node.OneOf), len(attachmentTransferBranchSpecs))
			}
			for _, branchRaw := range node.OneOf {
				branchNode := decodeSchemaNode(t, branchRaw)
				assertOnlySchemaKeys(t, branchRaw, "type", "additionalProperties", "required", "properties")
				if branchNode.Type != "object" || branchNode.AdditionalProperties == nil || *branchNode.AdditionalProperties {
					t.Fatalf("attachment.transfer branch must be object with additionalProperties:false")
				}
				expected := objectSchemaToSpec(t, branchNode, common, document)
				dirRule, ok := expected["direction"]
				if !ok || dirRule.constVal == "" {
					t.Fatalf("attachment.transfer branch missing direction const")
				}
				actual, ok := attachmentTransferBranchSpecs[dirRule.constVal]
				if !ok {
					t.Fatalf("Go binding missing attachment.transfer branch %q", dirRule.constVal)
				}
				if !reflect.DeepEqual(actual, expected) {
					t.Fatalf("Go attachment.transfer branch %q drift\nactual: %#v\nexpected: %#v", dirRule.constVal, actual, expected)
				}
			}
			continue
		}

		if method.Method == "conversation.send" {
			assertOnlySchemaKeys(t, resolvedRaw, "type", "additionalProperties", "required", "properties", "anyOf")
		} else if method.Method == "butler.inbox.resolve" || method.Method == "scheduledSend.set" {
			assertOnlySchemaKeys(t, resolvedRaw, "type", "additionalProperties", "required", "properties", "allOf")
		} else {
			assertOnlySchemaKeys(t, resolvedRaw, "type", "additionalProperties", "required", "properties")
		}
		if node.Type != "object" || node.AdditionalProperties == nil || *node.AdditionalProperties {
			t.Fatalf("%s.params must be an object with additionalProperties:false", method.Method)
		}

		expected := objectSchemaToSpec(t, node, common, document)

		actual, ok := rpcRequestParamSpecs[method.Method]
		if !ok {
			t.Fatalf("Go binding missing params spec for %s", method.Method)
		}
		if !reflect.DeepEqual(actual, expected) {
			t.Fatalf("Go params binding drift for %s\nactual: %#v\nexpected: %#v", method.Method, actual, expected)
		}
	}

	if len(seen) != len(rpcRequestParamSpecs) {
		extra := make([]string, 0)
		for method := range rpcRequestParamSpecs {
			if _, ok := seen[method]; !ok {
				extra = append(extra, method)
			}
		}
		sort.Strings(extra)
		t.Fatalf("Go params binding has methods absent from authority: %v", extra)
	}
}

type rpcSchemaDocument struct {
	Defs map[string]json.RawMessage `json:"$defs"`
}

type rpcSchemaNode struct {
	Ref                  string                     `json:"$ref"`
	Type                 string                     `json:"type"`
	AdditionalProperties *bool                      `json:"additionalProperties"`
	Required             []string                   `json:"required"`
	Properties           map[string]json.RawMessage `json:"properties"`
	OneOf                []json.RawMessage          `json:"oneOf"`
	Const                string                     `json:"const"`
	Enum                 []string                   `json:"enum"`
	MinLength            *int                       `json:"minLength"`
	MaxLength            *int                       `json:"maxLength"`
	Pattern              string                     `json:"pattern"`
	Minimum              *int64                     `json:"minimum"`
	Maximum              *int64                     `json:"maximum"`
	MinItems             *int                       `json:"minItems"`
	MaxItems             *int                       `json:"maxItems"`
	UniqueItems          bool                       `json:"uniqueItems"`
	Items                json.RawMessage            `json:"items"`
}

func objectSchemaToSpec(t *testing.T, node rpcSchemaNode, common rpcSchemaDocument, doc rpcSchemaDocument) map[string]rpcParamRule {
	t.Helper()
	expected := make(map[string]rpcParamRule, len(node.Properties))
	required := make(map[string]struct{}, len(node.Required))
	for _, name := range node.Required {
		required[name] = struct{}{}
	}
	for name, propertyRaw := range node.Properties {
		resolvedPropertyRaw := resolveSchemaRaw(t, propertyRaw, common, doc)
		property := decodeSchemaNode(t, resolvedPropertyRaw)
		assertOnlySchemaKeys(t, resolvedPropertyRaw, "type", "const", "enum", "minLength", "maxLength", "pattern", "minimum", "maximum", "minItems", "maxItems", "uniqueItems", "items", "description")
		_, isRequired := required[name]
		expected[name] = schemaNodeToParamRule(t, name, property, isRequired, common, doc)
	}
	return expected
}

func loadSchemaDocument(t *testing.T, path string) rpcSchemaDocument {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var document rpcSchemaDocument
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	return document
}

func resolveSchemaRaw(t *testing.T, raw json.RawMessage, common rpcSchemaDocument, doc rpcSchemaDocument) json.RawMessage {
	t.Helper()
	var reference struct {
		Ref string `json:"$ref"`
	}
	if err := json.Unmarshal(raw, &reference); err != nil {
		t.Fatal(err)
	}
	if reference.Ref == "" {
		return raw
	}
	name := reference.Ref[strings.LastIndex(reference.Ref, "/")+1:]
	if strings.HasPrefix(reference.Ref, "#/$defs/") {
		if resolved, ok := doc.Defs[name]; ok {
			return resolved
		}
	}
	resolved, ok := common.Defs[name]
	if !ok {
		t.Fatalf("unsupported or missing schema ref %q", reference.Ref)
	}
	return resolved
}

func decodeSchemaNode(t *testing.T, raw json.RawMessage) rpcSchemaNode {
	t.Helper()
	var node rpcSchemaNode
	if err := json.Unmarshal(raw, &node); err != nil {
		t.Fatal(err)
	}
	return node
}

func schemaNodeToParamRule(t *testing.T, name string, node rpcSchemaNode, required bool, common rpcSchemaDocument, doc rpcSchemaDocument) rpcParamRule {
	t.Helper()
	switch node.Type {
	case "string":
		if node.Const != "" {
			return constStringParam(required, node.Const)
		}
		if len(node.Enum) > 0 {
			return enumStringParam(required, node.Enum...)
		}
		if node.MinLength == nil || node.MaxLength == nil {
			t.Fatalf("string param %s must define minLength and maxLength", name)
		}
		rule := rpcParamRule{kind: rpcParamString, required: required, minLength: *node.MinLength, maxLength: *node.MaxLength, pattern: node.Pattern}
		if name == "data" && *node.MaxLength == int(MaxAllowedChunkBytes) {
			rule.maxBytes = int(MaxAllowedChunkBytes)
		}
		return rule
	case "integer":
		if node.Minimum == nil || node.Maximum == nil {
			t.Fatalf("integer param %s must define minimum and maximum", name)
		}
		return integerParam(required, *node.Minimum, *node.Maximum)
	case "boolean":
		return booleanParam(required)
	case "array":
		resolvedItems := resolveSchemaRaw(t, node.Items, common, doc)
		itemNode := decodeSchemaNode(t, resolvedItems)
		if itemNode.Type != "string" || itemNode.Pattern != remoteIDPattern {
			t.Fatalf("unsupported array item schema for %s", name)
		}
		if node.MinItems == nil || node.MaxItems == nil {
			t.Fatalf("array param %s must define minItems and maxItems", name)
		}
		return rpcParamRule{
			kind:        rpcParamRemoteIDArray,
			required:    required,
			minItems:    *node.MinItems,
			maxItems:    *node.MaxItems,
			uniqueItems: node.UniqueItems,
		}
	default:
		t.Fatalf("unsupported authority param type %q for %s", node.Type, name)
		return rpcParamRule{}
	}
}

func assertOnlySchemaKeys(t *testing.T, raw json.RawMessage, allowed ...string) {
	t.Helper()
	var object map[string]json.RawMessage
	if err := json.Unmarshal(raw, &object); err != nil {
		t.Fatal(err)
	}
	allowedSet := make(map[string]struct{}, len(allowed))
	for _, key := range allowed {
		allowedSet[key] = struct{}{}
	}
	for key := range object {
		if _, ok := allowedSet[key]; !ok {
			t.Fatalf("authority params schema uses unsupported keyword %q", key)
		}
	}
}

func rpcRequestEnvelopeForTest(t *testing.T, method, params string) *Envelope {
	t.Helper()
	payload, err := json.Marshal(RpcRequestPayload{Method: method, Params: json.RawMessage(params)})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	env := &Envelope{
		V:       ProtocolVersion,
		Type:    FrameTypeRpcRequest,
		ID:      "msg_rpc_params_test",
		HostID:  "host_1",
		SentAt:  now.Format(time.RFC3339Nano),
		Payload: payload,
	}
	if IsWriteMethod(method) {
		env.ExpiresAt = now.Add(time.Minute).Format(time.RFC3339Nano)
		env.IdempotencyKey = "abcdefghijklmnopqrstuv"
	}
	return env
}
