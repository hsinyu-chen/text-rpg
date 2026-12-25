
export type ParamsBag = Record<string, string | number | undefined> | undefined;

/** A dictionary key and the parameters to translate it with. */
export interface I18nMessage {
    readonly key: string;
    readonly params?: ParamsBag;
}
