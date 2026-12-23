export function checkStaging(options: {
	origin: string;
	webhookSecret: string;
	backupSecret: string;
	ownerId: string;
	memory?: boolean;
	timeoutMs?: number;
	intervalMs?: number;
	request?: (url: string, init: RequestInit) => Promise<Response>;
	log?: (line: string) => void;
}): Promise<void>;
