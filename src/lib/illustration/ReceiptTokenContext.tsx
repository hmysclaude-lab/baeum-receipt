import { createContext, useContext, type ReactNode } from 'react';

const ReceiptTokenContext = createContext<string | null>(null);

export function ReceiptTokenProvider({
  token,
  children,
}: {
  token: string | null | undefined;
  children: ReactNode;
}) {
  const clean = typeof token === 'string' && token.trim() ? token.trim() : null;
  return <ReceiptTokenContext.Provider value={clean}>{children}</ReceiptTokenContext.Provider>;
}

export function useReceiptToken(): string | null {
  return useContext(ReceiptTokenContext);
}
