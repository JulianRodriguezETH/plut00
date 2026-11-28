import '@fontsource/jersey-10/latin-400.css';
import '@fontsource/jersey-10/latin-ext-400.css';
import '@fontsource/jersey-20/latin-400.css';
import '@fontsource/jersey-20/latin-ext-400.css';
import './globals.css';
import { asset } from '@/lib/base.mjs';

export const metadata = {
  title: 'Plut00',
  description: 'A one-question trivia duel: the first right answer takes the pot. Demo with play money.',
  icons: { icon: asset('/favicon.ico'), apple: asset('/apple-touch-icon.png') },
};

export const viewport = { themeColor: '#000000', width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
