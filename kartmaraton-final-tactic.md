# Vytrvalostní závody motokár – konsolidovaná pravidla a logika čerpání jokerů

---

## 1️⃣ Výsledná verze pravidel (konsolidované zadání)

### Formát závodu
- **3 samostatné vytrvalostní závody**, každý v délce **60 minut (3600 s)**.
- Závod **končí přesně po 60:00**, rozjeté kolo se **nepočítá**, pokud není dokončeno.
- Pořadí v jednotlivém závodě určuje **počet dokončených kol**.

### Celkové pořadí
1. **Primární kritérium:**  
   Součet **dokončených kol ze všech tří závodů**.
2. **Tie‑break (při shodě kol):**  
   Aritmetický průměr z **průměrných časů na kolo v jednotlivých závodech**:

   \[
   TB = \frac{\bar t_1 + \bar t_2 + \bar t_3}{3}
   \]

   kde:

   \[
   \bar t_i = \frac{\sum \text{časů všech dokončených kol v závodě } i}{\text{počet dokončených kol v závodě } i}
   \]

#### Důležité upřesnění
- **Poslední nedokončené kolo se do průměru vůbec nezapočítává**  
  (ani časem, ani počtem kol).

---

### Jezdci a střídání
- Každý tým má **2 jezdce**.
- V každém závodě je **povinné jedno střídání jezdců**.
- Kolo, ve kterém proběhne střídání:
  - je **delší než běžné kolo** (penalizace střídání),
  - **nelze v něm jet joker lap**.

---

### Joker lap
- Joker lap je **zkrácené kolo**.
- Úspora času je **konstantní**:
  - **S = 5 sekund** oproti běžnému kolu.
- Joker:
  - lze jet **vícekrát po sobě**,
  - **nelze jet**:
    - v **prvních 2 minutách závodu (0:00–2:00)**,
    - v **posledních 2 minutách závodu (58:00–60:00)**,
    - v kole se střídáním.
- Joker zároveň slouží jako **bezrizikové předjetí**  
  (úzká trať, žádná povinnost uhýbat).

---

### Joker rozpočet
- **Celkem 30 jokerů** na všechny tři závody.
- Rozdělení mezi závody je **zcela volné**.

---

### Očekávané délky běžných kol (orientační)
- Závod 1: **41,3 s**
- Závod 2: **42,2 s** (nejdelší)
- Závod 3: **41,4 s**

---

## 2️⃣ Logika výpočtů pro čerpání jokerů  
*(zadání pro realtime predikční aplikaci)*

---

### A) Základní model závodu

#### Stavové proměnné (per závod)
- `t` – aktuální čas závodu [s]
- `R = 3600 − t` – zbývající čas [s]
- `N` – počet **dokončených kol**
- `sumLapTime` – součet časů dokončených kol
- `L_est` – odhad běžného kola (medián posledních K kol v čistém vzduchu)
- `D_est` – penalizace střídání (čas kola se střídáním − L_est)
- `J_used_i` – jokery použité v závodě *i*
- `J_rem` – zbývající jokery (globálně z 30)

#### Konstanty
- `S = 5 s` (úspora jokeru)
- `jokerAllowed = (t ≥ 120) AND (t ≤ 3480)`
- `swapDone ∈ {true,false}`

---

### B) Primární optimalizační cíl (tvrdý constraint)

> **Maximalizovat celkový počet dokončených kol přes všechny závody.**

- Jakékoliv rozhodnutí, které **sníží očekávaný počet kol v některém závodě**, je **nepřípustné**, i kdyby zlepšilo tie‑break.

---

### C) Predikce maximálního počtu kol v aktuálním závodě

#### Bez dalších jokerů
\[
N_0 = N + \left\lfloor \frac{R}{L_{est}} \right\rfloor
\]

#### S plánovanými jokery `j`
\[
N(j) = N + \left\lfloor \frac{R + j \cdot S}{L_{est}} \right\rfloor
\]

**Podmínky:**
- jokery lze započítat **jen pokud jejich použití proběhne do t ≤ 58:00**,
- pokud ještě nebylo střídání, je nutné odečíst **D_est**  
  (nelze ho kompenzovat jokerem ve stejném kole).

**Výstup:**
- `minJ_for_nextLap` – minimální počet jokerů pro získání **+1 kola**
- pokud `minJ_for_nextLap` není dosažitelný → **+1 kolo je nedosažitelné**

---

### D) Rozhodování o použití jokeru (lokálně)

#### 1️⃣ Joker pro **počet kol**
Použít joker, pokud:
- je nutné snížit časový deficit pro dosažení dalšího kola,
- joker lze jet před **58:00**.

---

#### 2️⃣ Joker jako **traffic management**
Použít joker, pokud:
- očekávaná ztráta kvůli provozu ≥ `S / 2` (≈ 2–3 s),
- nebo nelze předjet pomalejší kart **bez ztráty času do 1 kola**.

---

#### 3️⃣ Joker kolem střídání
- Pokud `swapDone == false` a jezdec je v provozu:
  - preferovat joker **1–2 kola před střídáním**
- Po střídání:
  - pokud jezdec vyjede do skupiny, **první možné kolo joker**

---

### E) Endgame logika (kritická)

#### Endgame checkpoint
- V čase **t ≈ 56:00** aplikace vyhodnotí:
  - zda je možné získat **ještě jedno celé kolo navíc**
  - kolik jokerů je nutné **utratit okamžitě**

#### Pravidlo
> Jokery určené k „nákupu posledního kola“ musí být **spotřebovány nejpozději do 58:00**.

---

### F) Tie‑break optimalizace (sekundární cíl)

#### Přínos jednoho jokeru v závodě *i*
\[
\Delta \bar t_i = -\frac{S}{N_i}
\]

#### Globální přínos do tie‑breaku
\[
\Delta TB = \frac{1}{3} \cdot \Delta \bar t_i
\]

#### Důsledek
- Joker má **největší hodnotu** v závodě s **nejmenším počtem kol**.

**Priorita závodů (očekávaně):**
1. Závod 2 (42,2 s)
2. Závod 3 (41,4 s)
3. Závod 1 (41,3 s)

**Pravidlo:**
> Jakmile je zajištěn maximální počet kol ve všech závodech, všechny „nadbytečné“ jokery alokuj do závodu s nejvyšší hodnotou \(-S / N_i\).

---

### G) Globální alokace jokerů mezi závody

Aplikace musí sledovat:
- `J_rem_total`
- `minJ_needed[závod]` pro každý zbývající závod

**Povolené použití jokeru:**
\[
J_{rem\_total} - 1 \ge \sum minJ_{needed\_remaining}
\]

Tím je zajištěno, že lokální optimalizace **nerozbije globální maximum kol**.

---

## Shrnutí (1 věta)

> **Algoritmus musí primárně maximalizovat počet dokončených kol (s tvrdým omezením jokerů do 58:00) a teprve poté optimalizovat tie‑break alokací nadbytečných jokerů do závodu s nejmenším počtem kol, kde má joker největší vliv −S/N.**

