import {createRoot} from 'react-dom/client';
import '@fontsource/geist/400.css';
import '@fontsource/geist/500.css';
import '@fontsource/geist/600.css';
import '@fontsource/geist/700.css';
import '@fontsource/inter/800.css';
import '@fontsource/newsreader/400.css';
import '@fontsource/newsreader/500.css';
import '@fontsource/newsreader/600.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import 'katex/dist/katex.min.css';
import App from './App.tsx';
import {CloudAuthGate, CloudAuthProvider} from './auth/CloudAuthContext.tsx';
import {ThemeProvider} from './domain/theme.tsx';
import './index.css';
import './auth/guestMode.css';

createRoot(document.getElementById('root')!).render(
  <ThemeProvider>
    <CloudAuthProvider>
      <CloudAuthGate>
        <App />
      </CloudAuthGate>
    </CloudAuthProvider>
  </ThemeProvider>,
);
