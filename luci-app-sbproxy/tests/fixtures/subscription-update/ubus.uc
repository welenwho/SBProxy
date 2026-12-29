export function connect() {
	return { call: () => ({ with_quic: true, with_utls: true }) };
}
