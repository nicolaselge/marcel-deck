# Source catalogue
Prefer WebFetch on the endpoints below; if the shell has network access, scripts can query them in bulk. Some APIs need a free key. Reference databases and peer-reviewed papers come before encyclopedias, which come before the general web.

**Universal**
- Wikidata SPARQL : `https://query.wikidata.org/sparql` (CC0)
- Wikipedia REST : `https://{langue}.wikipedia.org/api/rest_v1/page/summary/{titre}`
- Stanford Encyclopedia of Philosophy : plato.stanford.edu (metaphysics, no API)

**BIO: living things**
- GBIF : `https://api.gbif.org/v1/species/match?name=` et `/v1/occurrence/search` (distribution, co-occurrence)
- iNaturalist : `https://api.inaturalist.org/v1/taxa` et `/v1/observations` (dated, geolocated observations, seasonality)
- Catalogue of Life via ChecklistBank : `https://api.checklistbank.org`
- Animal Diversity Web : animaldiversity.org (behaviour, reproduction, diet)
- EltonTraits, PanTHERIA, AnAge : numeric traits (mass, diet, activity, longevity)
- TRY (plant traits, on request), Plants of the World Online (Kew), IUCN Red List (`api.iucnredlist.org`, key)

**ANA: anatomy and physiology**
- Ontologies UBERON et FMA via OLS : `https://www.ebi.ac.uk/ols4/api`
- NCBI E-utilities : `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/` (biomedical literature)
- UniProt : `https://rest.uniprot.org`
- Z-Anatomy, BodyParts3D : open-source 3D anatomical models

**PHY / ELM: physics**
- NIST CODATA : physics.nist.gov/cuu/Constants
- Engineering ToolBox : friction coefficients, densities, common properties (check against a primary source when it matters)

**CHI: chemistry and materials**
- PubChem PUG REST : `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/{nom}/JSON`
- NIST Chemistry WebBook : webbook.nist.gov
- Materials Project : `https://api.materialsproject.org` (key)

**NUC: nuclear**
- IAEA LiveChart of Nuclides : `https://nds.iaea.org/relnsd/v1/data` (isotopes, half-lives, decay modes)

**ENV: astronomy and space**
- JPL Horizons : `https://ssd.jpl.nasa.gov/api/horizons.api` (ephemerides)
- JPL Small-Body Database : `https://ssd-api.jpl.nasa.gov/sbdb.api`
- NASA Exoplanet Archive (TAP) : `https://exoplanetarchive.ipac.caltech.edu/TAP/sync`
- SIMBAD (TAP) : `https://simbad.cds.unistra.fr/simbad/sim-tap`
- api.nasa.gov (free key)
- Position of the sun and moon: local computation (astropy, pysolar, suncalc)

**GEO: Earth and climate**
- Open-Meteo : `https://api.open-meteo.com/v1/forecast` et `https://archive-api.open-meteo.com/v1/archive` (historical weather for a place and date)
- USGS : `https://earthquake.usgs.gov/fdsnws/event/1/query`

Check licences before commercial reuse of data (Wikidata is CC0; GBIF and iNaturalist vary, sometimes CC-BY-NC).
