"""Build route JSON (full + half) from the marathon GPX.
The half course = full course up to the Greenville/Ross junction (first pass, ~mile 8)
spliced to the full course where it rejoins Ross (~mile 21) through the finish."""
import json, math, re, sys

def hav(a, b):
    R = 6371000.0
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    h = math.sin(dp/2)**2 + math.cos(p1)*math.cos(p2)*math.sin(dl/2)**2
    return 2*R*math.asin(math.sqrt(h))

def cum(pts):
    d = [0.0]
    for i in range(1, len(pts)): d.append(d[-1] + hav(pts[i-1], pts[i]))
    return d

src = open(sys.argv[1]).read()
pts = [(float(a), float(b), float(e)) for a, b, e in re.findall(
    r'lat="([-\d.]+)" lon="([-\d.]+)">\s*<ele>([-\d.]+)</ele>', src)]
D = cum(pts)
MI = 1609.344
print("full km", D[-1]/1000)

# splice: i in miles 6..10, j in miles 19..23, minimizing distance
best = None
for i in range(len(pts)):
    if not (6*MI < D[i] < 10*MI): continue
    for j in range(len(pts)):
        if not (19*MI < D[j] < 23*MI): continue
        g = hav(pts[i], pts[j])
        if best is None or g < best[0]: best = (g, i, j)
g, i, j = best
print("splice gap m", round(g, 1), "at mi", D[i]/MI, D[j]/MI, pts[i], pts[j])
half = pts[:i+1] + pts[j:]
print("half km", cum(half)[-1]/1000)

def out(p):
    return [[round(a, 6), round(b, 6), round(e, 1)] for a, b, e in p]
json.dump({"full": out(pts), "half": out(half)}, open(sys.argv[2], "w"))
