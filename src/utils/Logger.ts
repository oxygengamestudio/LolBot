export enum LogLevel {
    NONE = 0,
    ERROR = 1,
    WARN = 2,
    INFO = 3,
    DEBUG = 4,
    TRACE = 5,
}

const LOG_COLORS: Record<LogLevel, string> = {
    [LogLevel.NONE]: '',          // Pas utilisé
    [LogLevel.ERROR]: '\x1b[31m', // Rouge
    [LogLevel.WARN]: '\x1b[33m',  // Jaune
    [LogLevel.INFO]: '\x1b[36m',  // Cyan
    [LogLevel.DEBUG]: '\x1b[35m', // Magenta
    [LogLevel.TRACE]: '\x1b[90m', // Gris
};

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const SENSITIVE_NAME = /token|secret|password|passwd|authorization|cookie|credential|signature|^(?:sig|lsig)$|(?:api|private|access|encryption)[_-]?key|(?:^|_)key$/i;
const DEFAULT_DIAGNOSTIC_SECONDS = 300;
const MAX_DIAGNOSTIC_SECONDS = 3_600;

function sanitizeLogText(value: string): string {
    return value.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, (character) => {
        switch (character) {
            case '\n': return '\\n';
            case '\r': return '\\r';
            case '\t': return '\\t';
            default: return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
        }
    });
}

function createRedactor(): (text: string) => string {
    const secrets = [...new Set(Object.entries(process.env)
        .filter(([name, value]) => SENSITIVE_NAME.test(name) && Boolean(value))
        .map(([, value]) => value!))].sort((a, b) => b.length - a.length);

    return (text: string): string => {
        let safe = text.replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, (rawUrl) => {
            try {
                const url = new URL(rawUrl);
                url.username = '';
                url.password = '';
                if (url.search) url.search = '?[redacted]';
                if (url.hash) url.hash = '#[redacted]';
                url.pathname = url.pathname.replace(/(\/api(?:\/v\d+)?\/webhooks\/[^/]+)\/.+/, '$1/[redacted]');
                return url.toString();
            } catch {
                return '[redacted-url]';
            }
        });
        for (const secret of secrets) safe = safe.split(secret).join('[redacted]');
        safe = safe.replace(/\b(?:Bearer|Bot)\s+[A-Za-z0-9._~+\/-]+=*/gi, '[redacted-authorization]');
        safe = safe.replace(
            /((?:["']?)(?:token|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret(?:[_-]?key)?|api[_-]?key|password|authorization|cookie|credentials)(?:["']?)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[[^\]]*\]|[^\s,;}]+)/gi,
            '$1[redacted]'
        );
        return safe;
    };
}

function redactLogData(value: unknown, redact: (text: string) => string, seen = new WeakSet<object>(), depth = 0): unknown {
    if (typeof value === 'string') return redact(value);
    if (typeof value === 'bigint' || typeof value === 'symbol') return String(value);
    if (typeof value === 'function') return '[Function]';
    if (!value || typeof value !== 'object') return value;
    if (seen.has(value)) return '[Circular]';
    if (depth >= 8) return '[Truncated]';
    seen.add(value);
    if (value instanceof Date) return value.toISOString();
    if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return `[Binary ${value.byteLength} bytes]`;
    if (Array.isArray(value)) return value.slice(0, 100).map(item => redactLogData(item, redact, seen, depth + 1));
    const record = value instanceof Error
        ? { ...value, name: value.name, message: value.message, stack: value.stack, cause: value.cause }
        : value;
    return Object.fromEntries(Object.entries(record).slice(0, 100).map(([key, item]) => [
        redact(key),
        SENSITIVE_NAME.test(key) ? '[redacted]' : redactLogData(item, redact, seen, depth + 1),
    ]));
}

export class Logger {
    private level: LogLevel;
    private restoreLevel: LogLevel | null = null;
    private restoreTimer: NodeJS.Timeout | null = null;
    private moduleColors: Map<string, string> = new Map();
    private colorIndex = 0;
    private availableColors = [
        '\x1b[32m', // Vert
        '\x1b[34m', // Bleu
        '\x1b[35m', // Magenta
        '\x1b[36m', // Cyan
        '\x1b[93m', // Jaune clair
        '\x1b[94m', // Bleu clair
        '\x1b[95m', // Magenta clair
        '\x1b[96m', // Cyan clair
    ];

    constructor(level?: LogLevel) {
        const levelFromEnv = process.env.LOG_LEVEL?.toUpperCase() || 'INFO';
        this.level = level ?? this.parseLevel(levelFromEnv);

        if (this.level >= LogLevel.DEBUG) {
            console.log(`${BOLD}[Logger]${RESET} Niveau de log: ${LogLevel[this.level]} (${this.level})`);
        }
    }

    getLevel(): LogLevel {
        return this.level;
    }

    isLevelEnabled(level: LogLevel): boolean {
        return level !== LogLevel.NONE && level <= this.level;
    }

    handleControlCommand(line: string): boolean {
        if (!/^lolbot:log-level(?:\s|$)/i.test(line)) return false;
        const match = /^lolbot:log-level (NONE|ERROR|WARN|INFO|DEBUG|TRACE)(?: ([0-9]+))?$/i.exec(line);
        const seconds = match?.[2] === undefined ? DEFAULT_DIAGNOSTIC_SECONDS : Number(match[2]);
        if (!match || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_DIAGNOSTIC_SECONDS) {
            console.log(this.formatMessage(LogLevel.WARN, 'Logger',
                'Commande invalide : lolbot:log-level TRACE [secondes de 1 à 3600] (défaut : 300).'));
            return true;
        }

        if (this.restoreTimer) clearTimeout(this.restoreTimer);
        this.restoreLevel ??= this.level;
        this.level = this.parseLevel(match[1].toUpperCase());
        this.restoreTimer = setTimeout(() => {
            this.level = this.restoreLevel ?? this.level;
            this.restoreLevel = null;
            this.restoreTimer = null;
            console.log(this.formatMessage(LogLevel.INFO, 'Logger', `Niveau de log restauré : ${LogLevel[this.level]}.`));
        }, seconds * 1_000);
        this.restoreTimer.unref?.();
        console.log(this.formatMessage(LogLevel.INFO, 'Logger',
            `Niveau de log temporaire : ${LogLevel[this.level]} pendant ${seconds}s, puis ${LogLevel[this.restoreLevel]}.`));
        return true;
    }

    private parseLevel(level: string): LogLevel {
        switch (level) {
            case 'NONE': return LogLevel.NONE;
            case 'ERROR': return LogLevel.ERROR;
            case 'WARN': return LogLevel.WARN;
            case 'INFO': return LogLevel.INFO;
            case 'DEBUG': return LogLevel.DEBUG;
            case 'TRACE': return LogLevel.TRACE;
            default: return LogLevel.INFO;
        }
    }

    private getModuleColor(module: string): string {
        if (!this.moduleColors.has(module)) {
            this.moduleColors.set(module, this.availableColors[this.colorIndex % this.availableColors.length]);
            this.colorIndex++;
        }
        return this.moduleColors.get(module)!;
    }

    private formatTimestamp(): string {
        const now = new Date();
        return now.toISOString().replace('T', ' ').substring(0, 23);
    }

    private formatMessage(level: LogLevel, module: string, message: string, data?: any): string {
        const redact = createRedactor();
        const timestamp = this.formatTimestamp();
        const levelName = LogLevel[level].padEnd(5);
        const levelColor = LOG_COLORS[level] || '';
        const safeModule = sanitizeLogText(redact(module));
        const safeMessage = sanitizeLogText(redact(message));
        const moduleColor = this.getModuleColor(safeModule);

        let formatted = `${BOLD}${timestamp}${RESET} ${levelColor}${levelName}${RESET} ${moduleColor}[${safeModule}]${RESET} ${safeMessage}`;

        if (data !== undefined) {
            if (data !== null && typeof data === 'object') {
                formatted += ` ${sanitizeLogText(JSON.stringify(redactLogData(data, redact)))}`;
            } else {
                formatted += ` ${sanitizeLogText(redact(String(data)))}`;
            }
        }

        return formatted;
    }

    private log(level: LogLevel, module: string, message: string, data?: any): void {
        if (this.isLevelEnabled(level)) {
            console.log(this.formatMessage(level, module, message, data));
        }
    }

    error(module: string, message: string, data?: any): void {
        this.log(LogLevel.ERROR, module, message, data);
    }

    warn(module: string, message: string, data?: any): void {
        this.log(LogLevel.WARN, module, message, data);
    }

    info(module: string, message: string, data?: any): void {
        this.log(LogLevel.INFO, module, message, data);
    }

    debug(module: string, message: string, data?: any): void {
        this.log(LogLevel.DEBUG, module, message, data);
    }

    trace(module: string, message: string, data?: any): void {
        this.log(LogLevel.TRACE, module, message, data);
    }

    // Méthode pour créer un logger avec un module pré-défini
    createModuleLogger(module: string) {
        return {
            error: (message: string, data?: any) => this.error(module, message, data),
            warn: (message: string, data?: any) => this.warn(module, message, data),
            info: (message: string, data?: any) => this.info(module, message, data),
            debug: (message: string, data?: any) => this.debug(module, message, data),
            trace: (message: string, data?: any) => this.trace(module, message, data),
        };
    }
}

export const logger = new Logger();
