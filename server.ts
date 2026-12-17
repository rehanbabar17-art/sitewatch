import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const jsServerPath = path.join(__dirname, 'server.js');

if (process.env.NODE_ENV === 'production' && fs.existsSync(jsServerPath)) {
  import('./server.js');
} else {
  import('./server_core.ts').catch(() => {
    if (fs.existsSync(jsServerPath)) {
      import('./server.js');
    }
  });
}
