package engine

import "testing"

func TestResultFileRejectsUnsafeLanguage(t *testing.T) {
	for _, language := range []string{"/../../x", "en/../../x", "", "中文"} {
		if got := ResultFile(language); got != "" {
			t.Errorf("ResultFile(%q) = %q", language, got)
		}
	}
}
