// Only preload this in tests with an injected fetch. Keep URL and address validation active.
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";

dns.lookup = async hostname => {
	if (!/^(?:api\.exa\.ai|mcp\.exa\.ai|(?:[\w-]+\.)*example\.(?:com|org))$/.test(hostname)) {
		throw new Error(`Unexpected fixture hostname: ${hostname}`);
	}
	return [{ address: "93.184.216.34", family: 4 }];
};
syncBuiltinESMExports();
