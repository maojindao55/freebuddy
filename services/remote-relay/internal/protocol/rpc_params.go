package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"unicode/utf8"
)

type rpcParamKind uint8

const (
	rpcParamString rpcParamKind = iota + 1
	rpcParamInteger
	rpcParamBoolean
	rpcParamRemoteIDArray
)

type rpcParamRule struct {
	kind        rpcParamKind
	required    bool
	minLength   int
	maxLength   int
	pattern     string
	constVal    string
	enumValues  []string
	minimum     int64
	maximum     int64
	maxBytes    int
	minItems    int
	maxItems    int
	uniqueItems bool
}

const (
	remoteIDPattern    = `^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,127}$`
	timestampPattern   = `^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?Z$`
	localDatePattern   = `^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$`
	hhmmPattern        = `^([01][0-9]|2[0-3]):[0-5][0-9]$`
	opaqueTokenPattern = `^[A-Za-z0-9._~-]+$`
	mimeTypePattern    = `^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$`
)

var (
	localDateRegex = regexp.MustCompile(localDatePattern)
	hhmmRegex      = regexp.MustCompile(hhmmPattern)
)

func stringParam(required bool, minLength, maxLength int) rpcParamRule {
	return rpcParamRule{kind: rpcParamString, required: required, minLength: minLength, maxLength: maxLength}
}

func constStringParam(required bool, val string) rpcParamRule {
	return rpcParamRule{kind: rpcParamString, required: required, constVal: val}
}

func enumStringParam(required bool, values ...string) rpcParamRule {
	return rpcParamRule{kind: rpcParamString, required: required, enumValues: values}
}

func hhmmParam(required bool) rpcParamRule {
	return rpcParamRule{kind: rpcParamString, required: required, minLength: 5, maxLength: 5, pattern: hhmmPattern}
}

func remoteIDParam(required bool) rpcParamRule {
	return rpcParamRule{kind: rpcParamString, required: required, minLength: 1, maxLength: 128, pattern: remoteIDPattern}
}

func localDateParam(required bool) rpcParamRule {
	return rpcParamRule{kind: rpcParamString, required: required, minLength: 10, maxLength: 10, pattern: localDatePattern}
}

func opaqueTokenParam(required bool) rpcParamRule {
	return rpcParamRule{kind: rpcParamString, required: required, minLength: 32, maxLength: 512, pattern: opaqueTokenPattern}
}

func mimeTypeParam(required bool) rpcParamRule {
	return rpcParamRule{kind: rpcParamString, required: required, minLength: 3, maxLength: 128, pattern: mimeTypePattern}
}

func integerParam(required bool, minimum, maximum int64) rpcParamRule {
	return rpcParamRule{kind: rpcParamInteger, required: required, minimum: minimum, maximum: maximum}
}

func booleanParam(required bool) rpcParamRule {
	return rpcParamRule{kind: rpcParamBoolean, required: required}
}

func timestampParam(required bool) rpcParamRule {
	return rpcParamRule{kind: rpcParamString, required: required, minLength: 20, maxLength: 40, pattern: timestampPattern}
}

func remoteIDArrayParam(required bool, minItems, maxItems int) rpcParamRule {
	return rpcParamRule{kind: rpcParamRemoteIDArray, required: required, minItems: minItems, maxItems: maxItems, uniqueItems: true}
}

var rpcRequestParamSpecs = map[string]map[string]rpcParamRule{
	"host.status": {},
	"sync.snapshot": {
		"conversationLimit": integerParam(false, 1, 100),
	},
	"project.list": {
		"cursor": stringParam(false, 1, 256),
		"limit":  integerParam(false, 1, 100),
	},
	"agent.list": {
		"projectId": remoteIDParam(false),
		"cursor":    stringParam(false, 1, 256),
		"limit":     integerParam(false, 1, 100),
	},
	"conversation.list": {
		"projectId": remoteIDParam(false),
		"cursor":    stringParam(false, 1, 256),
		"limit":     integerParam(false, 1, 100),
	},
	"conversation.get": {
		"conversationId": remoteIDParam(true),
	},
	"conversation.models": {
		"conversationId": remoteIDParam(true),
	},
	"conversation.digest": {
		"conversationId": remoteIDParam(true),
	},
	"conversation.yearSummary": {
		"year":     integerParam(true, 2000, 2100),
		"asOf":     timestampParam(true),
		"timeZone": stringParam(true, 1, 64),
	},
	"message.list": {
		"conversationId": remoteIDParam(true),
		"cursor":         stringParam(false, 1, 256),
		"limit":          integerParam(false, 1, 100),
	},
	"task.list": {
		"projectId":      remoteIDParam(false),
		"conversationId": remoteIDParam(false),
		"cursor":         stringParam(false, 1, 256),
		"limit":          integerParam(false, 1, 100),
	},
	"task.readLog": {
		"taskId": remoteIDParam(true),
		"cursor": stringParam(false, 1, 256),
		"limit":  integerParam(false, 1, 100),
	},
	"workflow.list": {
		"cursor": stringParam(false, 1, 256),
		"limit":  integerParam(false, 1, 100),
	},
	"workflow.get": {
		"workflowId": remoteIDParam(true),
	},
	"delegation.list": {
		"cursor": stringParam(false, 1, 256),
		"limit":  integerParam(false, 1, 100),
	},
	"delegation.get": {
		"delegationId": remoteIDParam(true),
	},
	"usage.summary": {},
	"brief.list": {
		"limit": integerParam(false, 1, 30),
	},
	"brief.get": {
		"localDate": localDateParam(false),
	},
	"brief.generate": {
		"localDate": localDateParam(true),
		"force":     booleanParam(false),
	},
	"butler.overview": {},
	"butler.inbox.list": {
		"status": enumStringParam(false, "pending", "approved", "dismissed", "resolved", "all"),
		"limit":  integerParam(false, 1, 50),
	},
	"butler.dispatch.list": {
		"status": enumStringParam(false, "running", "completed", "failed", "cancelled", "all"),
		"limit":  integerParam(false, 1, 50),
	},
	"butler.worktree.inspect": {
		"dispatchId": remoteIDParam(true),
	},
	"butler.memory.list": {
		"category": enumStringParam(false, "preference", "project", "workflow", "fact"),
		"limit":    integerParam(false, 1, 100),
	},
	"butler.session.ensure": {
		"botId":     remoteIDParam(false),
		"createNew": booleanParam(false),
	},
	"butler.inbox.resolve": {
		"id":            remoteIDParam(false),
		"action":        enumStringParam(true, "approve", "dismiss", "mark_read", "mark_all_read"),
		"executeAction": booleanParam(false),
		"note":          stringParam(false, 0, 500),
	},
	"butler.dispatch.cancel": {
		"dispatchId": remoteIDParam(true),
	},
	"butler.worktree.apply": {
		"dispatchId": remoteIDParam(true),
		"cleanup":    booleanParam(false),
	},
	"butler.worktree.cleanup": {
		"dispatchId": remoteIDParam(true),
	},
	"butler.memory.upsert": {
		"id":       remoteIDParam(false),
		"category": enumStringParam(false, "preference", "project", "workflow", "fact"),
		"title":    stringParam(true, 1, 160),
		"content":  stringParam(true, 1, 2000),
		"pinned":   booleanParam(false),
		"enabled":  booleanParam(false),
	},
	"butler.memory.delete": {
		"id": remoteIDParam(true),
	},
	"butler.settings.set": {
		"runtimeKey":        remoteIDParam(false),
		"replyMode":         enumStringParam(false, "all", "attention_only", "off"),
		"quietHoursEnabled": booleanParam(false),
		"quietHoursStart":   hhmmParam(false),
		"quietHoursEnd":     hhmmParam(false),
	},
	"scheduledSend.list": {
		"conversationId": remoteIDParam(false),
	},
	"scheduledSend.set": {
		"conversationId": remoteIDParam(true),
		"content":        stringParam(true, 0, 32768),
		"attachmentIds":  remoteIDArrayParam(false, 1, MaxMessageAttachments),
		"triggerKind":    enumStringParam(true, "schedule", "delay", "quota_reset"),
		"fireAt":         timestampParam(false),
		"delayMs":        integerParam(false, 60000, 2592000000),
	},
	"scheduledSend.cancel": {
		"conversationId": remoteIDParam(true),
		"taskId":         remoteIDParam(false),
	},
	"scheduledSend.sendNow": {
		"conversationId": remoteIDParam(true),
		"taskId":         remoteIDParam(false),
	},
	"attachment.transfer": nil,
	"conversation.create": {
		"projectId": remoteIDParam(true),
		"title":     stringParam(false, 1, 200),
		"agentId":   remoteIDParam(false),
	},
	"conversation.setModel": {
		"conversationId": remoteIDParam(true),
		"modelId":        remoteIDParam(true),
	},
	"conversation.rename": {
		"conversationId": remoteIDParam(true),
		"title":          stringParam(true, 1, 200),
	},
	"conversation.archive": {
		"conversationId": remoteIDParam(true),
	},
	"conversation.delete": {
		"conversationId": remoteIDParam(true),
	},
	"conversation.send": {
		"conversationId": remoteIDParam(true),
		"content":        stringParam(true, 0, 32768),
		"attachmentIds":  remoteIDArrayParam(false, 1, MaxMessageAttachments),
	},
	"conversation.markRead": {
		"conversationId": remoteIDParam(true),
	},
	"run.stop": {
		"runId": remoteIDParam(true),
	},
	"permission.respond": {
		"decisionId": remoteIDParam(true),
		"allow":      booleanParam(true),
	},
	"authentication.respond": {
		"decisionId": remoteIDParam(true),
		"allow":      booleanParam(true),
	},
	"workflow.start": {
		"workflowId":     remoteIDParam(true),
		"conversationId": remoteIDParam(false),
	},
	"workflow.stop": {
		"workflowId": remoteIDParam(true),
	},
	"delegation.start": {
		"teamId":         remoteIDParam(true),
		"conversationId": remoteIDParam(true),
		"prompt":         stringParam(true, 1, 32768),
	},
	"delegation.stop": {
		"delegationId": remoteIDParam(true),
	},
	"terminal.create": {
		"projectId": remoteIDParam(true),
		"cols":      integerParam(false, 20, 300),
		"rows":      integerParam(false, 5, 100),
	},
	"terminal.input": {
		"terminalId": remoteIDParam(true),
		"data":       {kind: rpcParamString, required: true, minLength: 0, maxLength: 32768, maxBytes: int(MaxAllowedChunkBytes)},
	},
	"terminal.resize": {
		"terminalId": remoteIDParam(true),
		"cols":       integerParam(true, 20, 300),
		"rows":       integerParam(true, 5, 100),
	},
	"terminal.snapshot": {
		"terminalId": remoteIDParam(true),
	},
	"terminal.close": {
		"terminalId": remoteIDParam(true),
	},
}

var attachmentTransferBranchSpecs = map[string]map[string]rpcParamRule{
	"upload": {
		"direction":     constStringParam(true, "upload"),
		"transferId":    remoteIDParam(true),
		"transferToken": opaqueTokenParam(true),
		"name":          stringParam(true, 1, 120),
		"mimeType":      mimeTypeParam(false),
		"declaredSize":  integerParam(false, 0, MaxAttachmentBytes),
	},
	"download": {
		"direction":     constStringParam(true, "download"),
		"transferId":    remoteIDParam(true),
		"transferToken": opaqueTokenParam(true),
		"attachmentId":  remoteIDParam(true),
		"variant":       constStringParam(false, "thumb"),
	},
}

// ValidateRPCRequestParams validates rpc.request params against the frozen v1 method schemas.
func ValidateRPCRequestParams(method string, raw json.RawMessage) error {
	spec, ok := rpcRequestParamSpecs[method]
	if !ok {
		return fmt.Errorf("method %q is not registered in remote protocol v1", method)
	}

	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return errors.New("rpc.request params must be a non-null JSON object")
	}

	var params map[string]json.RawMessage
	if err := unmarshalStrict(trimmed, &params); err != nil {
		return fmt.Errorf("rpc.request params must be a JSON object: %w", err)
	}
	if params == nil {
		return errors.New("rpc.request params must be a non-null JSON object")
	}

	if method == "attachment.transfer" {
		rawDir, ok := params["direction"]
		if !ok || bytes.Equal(bytes.TrimSpace(rawDir), []byte("null")) {
			return errors.New(`rpc.request params for "attachment.transfer" missing required field "direction"`)
		}
		var dir string
		if err := json.Unmarshal(rawDir, &dir); err != nil {
			return errors.New(`invalid rpc.request params for "attachment.transfer": field "direction" must be a string`)
		}
		branchSpec, ok := attachmentTransferBranchSpecs[dir]
		if !ok {
			return fmt.Errorf(`invalid rpc.request params for "attachment.transfer": unsupported direction %q`, dir)
		}
		spec = branchSpec
	}

	for name, rule := range spec {
		value, present := params[name]
		if rule.required && (!present || bytes.Equal(bytes.TrimSpace(value), []byte("null"))) {
			return fmt.Errorf("rpc.request params for %q missing required field %q", method, name)
		}
	}

	for name, value := range params {
		rule, allowed := spec[name]
		if !allowed {
			return fmt.Errorf("unknown field %q in rpc.request params for %q", name, method)
		}
		if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return fmt.Errorf("rpc.request params field %q for %q must not be null", name, method)
		}
		if err := validateRPCParamValue(name, value, rule); err != nil {
			return fmt.Errorf("invalid rpc.request params for %q: %w", method, err)
		}
	}

	if method == "conversation.send" {
		var content string
		if err := json.Unmarshal(params["content"], &content); err != nil {
			return errors.New(`invalid rpc.request params for "conversation.send": field "content" must be a string`)
		}
		if utf8.RuneCountInString(content) == 0 {
			if _, hasAttachments := params["attachmentIds"]; !hasAttachments {
				return errors.New(`invalid rpc.request params for "conversation.send": content or attachmentIds must be non-empty`)
			}
		}
	}

	if method == "butler.inbox.resolve" {
		var action string
		if err := json.Unmarshal(params["action"], &action); err != nil {
			return errors.New(`invalid rpc.request params for "butler.inbox.resolve": field "action" must be a string`)
		}
		if action != "mark_all_read" {
			idVal, present := params["id"]
			if !present || bytes.Equal(bytes.TrimSpace(idVal), []byte("null")) {
				return errors.New(`rpc.request params for "butler.inbox.resolve" missing required field "id"`)
			}
		}
	}

	if method == "scheduledSend.set" {
		var content string
		if err := json.Unmarshal(params["content"], &content); err != nil {
			return errors.New(`invalid rpc.request params for "scheduledSend.set": field "content" must be a string`)
		}
		if utf8.RuneCountInString(content) == 0 {
			if _, hasAttachments := params["attachmentIds"]; !hasAttachments {
				return errors.New(`invalid rpc.request params for "scheduledSend.set": content or attachmentIds must be non-empty`)
			}
		}
		_, hasFireAt := params["fireAt"]
		_, hasDelayMs := params["delayMs"]
		if hasFireAt == hasDelayMs {
			return errors.New(`invalid rpc.request params for "scheduledSend.set": exactly one of fireAt or delayMs must be provided`)
		}
	}

	return nil
}

func validateRPCParamValue(name string, raw json.RawMessage, rule rpcParamRule) error {
	switch rule.kind {
	case rpcParamString:
		var value string
		if err := json.Unmarshal(raw, &value); err != nil {
			return fmt.Errorf("field %q must be a string", name)
		}
		if rule.constVal != "" {
			if value != rule.constVal {
				return fmt.Errorf("field %q must equal %q", name, rule.constVal)
			}
			return nil
		}
		if len(rule.enumValues) > 0 {
			for _, candidate := range rule.enumValues {
				if value == candidate {
					return nil
				}
			}
			return fmt.Errorf("field %q value %q is not an allowed enum value", name, value)
		}
		length := utf8.RuneCountInString(value)
		if length < rule.minLength || length > rule.maxLength {
			return fmt.Errorf("field %q length %d out of bounds [%d, %d]", name, length, rule.minLength, rule.maxLength)
		}
		switch rule.pattern {
		case remoteIDPattern:
			if !remoteIDRegex.MatchString(value) {
				return fmt.Errorf("field %q does not match RemoteId", name)
			}
		case opaqueTokenPattern:
			if !opaqueTokenRegex.MatchString(value) {
				return fmt.Errorf("field %q does not match OpaqueToken", name)
			}
		case mimeTypePattern:
			if !mimeTypeRegex.MatchString(value) {
				return fmt.Errorf("field %q does not match mimeType pattern", name)
			}
		case hhmmPattern:
			if !hhmmRegex.MatchString(value) {
				return fmt.Errorf("field %q does not match HH:MM", name)
			}
		case timestampPattern:
			if err := ValidateTimestamp(value); err != nil {
				return fmt.Errorf("field %q invalid timestamp: %w", name, err)
			}
		}
		if rule.pattern == localDatePattern && !localDateRegex.MatchString(value) {
			return fmt.Errorf("field %q does not match YYYY-MM-DD", name)
		}
		if rule.maxBytes > 0 && len([]byte(value)) > rule.maxBytes {
			return fmt.Errorf("field %q UTF-8 byte length %d exceeds %d", name, len([]byte(value)), rule.maxBytes)
		}
		return nil

	case rpcParamRemoteIDArray:
		var items []json.RawMessage
		if err := unmarshalStrict(raw, &items); err != nil || items == nil {
			return fmt.Errorf("field %q must be an array", name)
		}
		if len(items) < rule.minItems || len(items) > rule.maxItems {
			return fmt.Errorf("field %q length %d out of bounds [%d, %d]", name, len(items), rule.minItems, rule.maxItems)
		}
		seen := make(map[string]struct{}, len(items))
		for idx, itemRaw := range items {
			if bytes.Equal(bytes.TrimSpace(itemRaw), []byte("null")) {
				return fmt.Errorf("field %q[%d] must not be null", name, idx)
			}
			var item string
			if err := json.Unmarshal(itemRaw, &item); err != nil {
				return fmt.Errorf("field %q[%d] must be a string", name, idx)
			}
			if err := ValidateRemoteID(item); err != nil {
				return fmt.Errorf("field %q[%d] invalid RemoteId: %w", name, idx, err)
			}
			if rule.uniqueItems {
				if _, dup := seen[item]; dup {
					return fmt.Errorf("field %q contains duplicate RemoteId %q", name, item)
				}
				seen[item] = struct{}{}
			}
		}
		return nil

	case rpcParamInteger:
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		var value any
		if err := dec.Decode(&value); err != nil {
			return fmt.Errorf("field %q must be an integer", name)
		}
		number, ok := value.(json.Number)
		if !ok {
			return fmt.Errorf("field %q must be an integer", name)
		}
		parsed, err := strconv.ParseFloat(number.String(), 64)
		if err != nil || math.IsInf(parsed, 0) || math.Trunc(parsed) != parsed {
			return fmt.Errorf("field %q must be an integer", name)
		}
		if parsed < float64(rule.minimum) || parsed > float64(rule.maximum) {
			return fmt.Errorf("field %q value %s out of bounds [%d, %d]", name, number, rule.minimum, rule.maximum)
		}
		return nil

	case rpcParamBoolean:
		var value bool
		if err := json.Unmarshal(raw, &value); err != nil {
			return fmt.Errorf("field %q must be a boolean", name)
		}
		return nil

	default:
		return fmt.Errorf("field %q has unsupported validation rule", name)
	}
}
