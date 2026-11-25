// Package skills embeds the agent skill markdown shipped with the infiarxiv CLI.
package skills

import _ "embed"

// SkillMD is the embedded contents of skills/infiarxiv/SKILL.md.
//
//go:embed infiarxiv/SKILL.md
var SkillMD []byte
