package arxiv

import "testing"

func TestParseID(t *testing.T) {
	cases := map[string][2]string{
		"2401.01234":                             {"2401.01234", ""},
		"2401.01234v3":                           {"2401.01234", "v3"},
		"arXiv:2401.01234":                       {"2401.01234", ""},
		"https://arxiv.org/abs/2401.01234v2":     {"2401.01234", "v2"},
		"https://arxiv.org/pdf/2401.01234":       {"2401.01234", ""},
		"hep-th/9901001":                         {"hep-th/9901001", ""},
		"http://arxiv.org/abs/math.GT/0309136v1": {"math.GT/0309136", "v1"},
	}
	for in, want := range cases {
		id, v, ok := ParseID(in)
		if !ok || id != want[0] || v != want[1] {
			t.Errorf("ParseID(%q) = %q %q %v, want %v", in, id, v, ok, want)
		}
	}
	for _, in := range []string{"attention 2024", "transformer", "1234"} {
		if _, _, ok := ParseID(in); ok {
			t.Errorf("ParseID(%q) should not match", in)
		}
	}
}
