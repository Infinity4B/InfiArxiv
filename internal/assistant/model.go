package assistant

import "strings"

// Choice is a provider's model.
type Choice struct {
	ProviderID string
	Model      string
}

func (c Choice) complete() bool {
	return c.ProviderID != "" && strings.TrimSpace(c.Model) != ""
}

// ResolveModel picks the model that answers req: the request's, else the
// thread's (t is nil for a new thread), else def, the settings' model. A
// choice counts only with both a provider and a model, and only while
// known reports its provider as configured, so threads saved before they
// kept a provider, or whose provider was removed, use def.
func ResolveModel(req Request, t *Thread, def Choice, known func(providerID string) bool) Choice {
	usable := func(c Choice) bool { return c.complete() && known(c.ProviderID) }
	if c := (Choice{req.ProviderID, strings.TrimSpace(req.Model)}); usable(c) {
		return c
	}
	if t != nil {
		if c := (Choice{t.ProviderID, strings.TrimSpace(t.Model)}); usable(c) {
			return c
		}
	}
	return Choice{def.ProviderID, strings.TrimSpace(def.Model)}
}
