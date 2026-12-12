"""Parse one published CSI closeweight workbook from stdin. No network or writes."""
import json
import sys

import xlrd


def parse(data, code):
    sheet = xlrd.open_workbook(file_contents=data, on_demand=True).sheet_by_index(0)
    if sheet.nrows < 2 or sheet.ncols != 10 or "权重" not in sheet.cell_value(0, 9):
        raise ValueError("unexpected weight sheet")
    date = str(sheet.cell_value(1, 0))
    names = {}
    for i in range(1, sheet.nrows):
        row = sheet.row_values(i)
        if str(row[0]) != date or str(row[1]) != code:
            raise ValueError("inconsistent date or code")
        symbol = str(row[4]).strip()
        if not symbol.isdigit() or len(symbol) != 6 or symbol in names:
            raise ValueError("unexpected constituent")
        names[symbol] = dict(code=symbol, name=row[5].strip(), weight=float(row[9]))
    if not 99.5 <= sum(m["weight"] for m in names.values()) <= 100.5:
        raise ValueError("incomplete weights")
    return dict(date=f"{date[:4]}-{date[4:6]}-{date[6:]}", names=list(names.values()))


if __name__ == "__main__":
    print(json.dumps(parse(sys.stdin.buffer.read(), sys.argv[1]), ensure_ascii=False))
