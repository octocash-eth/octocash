import { createContext, type ReactNode, useContext } from "react";
import type { WalletTable } from "./features";

const DataGridContext = createContext<WalletTable | undefined>(undefined);

function useDataGrid(): WalletTable {
  const table = useContext(DataGridContext);
  if (!table) {
    throw new Error("useDataGrid must be used within a DataGrid");
  }
  return table;
}

/** Gives the pagination controls their table. */
function DataGrid({ children, table }: { children: ReactNode; table: WalletTable }) {
  return <DataGridContext.Provider value={table}>{children}</DataGridContext.Provider>;
}

export { DataGrid, useDataGrid };
