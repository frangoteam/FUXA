/**
 * uPlot draws a line between samples and only shows the point markers when the
 * x axis is sparse. Series share one x axis with nulls for the other tags, so a
 * sample with nothing to connect to was not drawn at all (e.g. a tag that changed
 * once in the chart period next to a busy one). Return those samples so they are
 * drawn as points.
 */
export function isolatedPoints(values: ArrayLike<number | null | undefined>, i0: number, i1: number, spanGaps: boolean): number[] | null {
    const result: number[] = [];
    let count = 0;
    let last = -1;
    for (let i = Math.max(i0, 0); i <= i1 && i < values.length; i++) {
        if (values[i] == null) {
            continue;
        }
        count++;
        last = i;
        if (!spanGaps && (i === i0 || values[i - 1] == null) && (i === i1 || values[i + 1] == null)) {
            result.push(i);
        }
    }
    if (spanGaps) {
        return count === 1 ? [last] : null;
    }
    return result.length ? result : null;
}
