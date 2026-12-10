import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import 'katex/dist/katex.min.css';
import { Theme } from '@astryxdesign/core/theme';
import { defaultThemeSlug, themeModes, themes } from './astryx-themes.ts';
import './styles/tokens.css';
import './styles/workspace.css';
import './themes/baeum/hsteps.css';
import './styles/lineage.css';
import './styles/receipt.css';
import './styles/exam-item.css';
// Phone layouts load last so they override the desktop/tablet rules (docs/agy/TASK-MOBILE-UX.md).
import './styles/mobile-workspace.css';
import './styles/mobile-shell.css';
import { App } from './App.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Theme theme={themes[defaultThemeSlug]} mode={themeModes[defaultThemeSlug] ?? 'light'}>
      <App />
    </Theme>
  </StrictMode>,
);
