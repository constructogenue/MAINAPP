import type { ReactNode } from 'react';
import './erp.css';

export const metadata = {
  title: 'HRMS Portal',
  description: 'Standalone HRMS & Employee Self-Service Portal',
};

export default function RootLayout({ children }: { children: ReactNode }): ReactNode {
  return (
    <html lang="en">
      <body style={{ margin: 0, background: '#f6f6f7', color: '#18181b', fontFamily: 'system-ui, -apple-system, sans-serif' }}>
        {children}
      </body>
    </html>
  );
}
