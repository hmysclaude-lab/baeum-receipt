// The baeum theme. `astryx experimental theme editor` wrote this file once and never changes it again.
// The checked settings live in baeum.settings.json and the generated baeum.settings.ts;
// change them with `astryx experimental theme editor set baeum ...`. Add your own changes below: they win over the settings.
import {defineTheme} from '@astryxdesign/core/theme';
import {baeumSettings} from './baeum.settings';

export const baeumTheme = defineTheme({
  extends: baeumSettings,
  name: 'baeum',
});
