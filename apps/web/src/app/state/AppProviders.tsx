import type { ReactNode } from 'react';
import { CapabilitiesProvider } from './CapabilitiesContext.js';
import { RoomProvider } from './RoomContext.js';
import { SettingsProvider } from './SettingsContext.js';
import { ShellUiProvider } from './ShellUiContext.js';
import { WorkbenchUiProvider } from './WorkbenchUiContext.js';

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <ShellUiProvider>
      <WorkbenchUiProvider>
        <SettingsProvider>
          <RoomProvider>
            <CapabilitiesProvider>{children}</CapabilitiesProvider>
          </RoomProvider>
        </SettingsProvider>
      </WorkbenchUiProvider>
    </ShellUiProvider>
  );
}
