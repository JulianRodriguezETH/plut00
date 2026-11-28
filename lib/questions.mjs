// The question bank. `a` is the index of the right option as written here; options are shuffled for every duel.
// Facts were chosen to be settled and stable: nothing that changes from one year to the next.

export const QUESTIONS = [
  // space
  { id: 's1', q: 'Which planet has the shortest year?', o: ['Mercury', 'Venus', 'Mars', 'Earth'], a: 0 },
  { id: 's2', q: 'What is the largest moon of Pluto?', o: ['Charon', 'Titan', 'Triton', 'Europa'], a: 0 },
  { id: 's3', q: 'Which planet spins on its side, with a tilt of about 98 degrees?', o: ['Uranus', 'Neptune', 'Saturn', 'Jupiter'], a: 0 },
  { id: 's4', q: 'What is the closest star to the Sun?', o: ['Proxima Centauri', 'Sirius', 'Betelgeuse', 'Vega'], a: 0 },
  { id: 's5', q: 'In which year did people first walk on the Moon?', o: ['1969', '1961', '1972', '1957'], a: 0 },
  { id: 's6', q: 'Which planet has the tallest known volcano, Olympus Mons?', o: ['Mars', 'Venus', 'Mercury', 'Jupiter'], a: 0 },
  { id: 's7', q: 'What kind of object is Pluto, by its 2006 classification?', o: ['Dwarf planet', 'Gas giant', 'Comet', 'Moon'], a: 0 },
  { id: 's8', q: 'Roughly how long does sunlight take to reach Earth?', o: ['8 minutes', '8 seconds', '8 hours', '1 second'], a: 0 },

  // science
  { id: 'c1', q: 'What is the chemical symbol for gold?', o: ['Au', 'Ag', 'Go', 'Gd'], a: 0 },
  { id: 'c2', q: 'How many bones does an adult human body have?', o: ['206', '186', '226', '306'], a: 0 },
  { id: 'c3', q: 'Which gas makes up most of the air we breathe?', o: ['Nitrogen', 'Oxygen', 'Carbon dioxide', 'Argon'], a: 0 },
  { id: 'c4', q: 'What is the hardest natural material?', o: ['Diamond', 'Quartz', 'Steel', 'Granite'], a: 0 },
  { id: 'c5', q: 'Which particle carries a negative electric charge?', o: ['Electron', 'Proton', 'Neutron', 'Photon'], a: 0 },
  { id: 'c6', q: 'At sea level, at what temperature does water boil?', o: ['100 °C', '90 °C', '120 °C', '212 °C'], a: 0 },
  { id: 'c7', q: 'Which organ pumps blood through the human body?', o: ['Heart', 'Liver', 'Lungs', 'Kidneys'], a: 0 },
  { id: 'c8', q: 'What is the chemical formula of table salt?', o: ['NaCl', 'KCl', 'NaOH', 'CaCO3'], a: 0 },
  { id: 'c9', q: 'Which scientist wrote down the three laws of motion?', o: ['Isaac Newton', 'Albert Einstein', 'Galileo Galilei', 'Nikola Tesla'], a: 0 },
  { id: 'c10', q: 'What is the most abundant element in the universe?', o: ['Hydrogen', 'Helium', 'Oxygen', 'Carbon'], a: 0 },

  // geography
  { id: 'g1', q: 'What is the capital of Australia?', o: ['Canberra', 'Sydney', 'Melbourne', 'Perth'], a: 0 },
  { id: 'g2', q: 'Which is the largest ocean on Earth?', o: ['Pacific', 'Atlantic', 'Indian', 'Arctic'], a: 0 },
  { id: 'g3', q: 'Which river runs through Cairo?', o: ['Nile', 'Tigris', 'Niger', 'Danube'], a: 0 },
  { id: 'g4', q: 'What is the capital of Canada?', o: ['Ottawa', 'Toronto', 'Vancouver', 'Montreal'], a: 0 },
  { id: 'g5', q: 'Mount Everest sits on the border of Nepal and which other country?', o: ['China', 'India', 'Bhutan', 'Pakistan'], a: 0 },
  { id: 'g6', q: 'Which country has the city of Cartagena de Indias?', o: ['Colombia', 'Spain', 'Mexico', 'Peru'], a: 0 },
  { id: 'g7', q: 'What is the smallest country in the world by area?', o: ['Vatican City', 'Monaco', 'San Marino', 'Malta'], a: 0 },
  { id: 'g8', q: 'Which desert covers much of northern Africa?', o: ['Sahara', 'Gobi', 'Kalahari', 'Atacama'], a: 0 },
  { id: 'g9', q: 'What is the capital of Japan?', o: ['Tokyo', 'Kyoto', 'Osaka', 'Nagoya'], a: 0 },
  { id: 'g10', q: 'Which continent has the most countries?', o: ['Africa', 'Asia', 'Europe', 'South America'], a: 0 },

  // history and myth
  { id: 'h1', q: 'In Roman myth, what does Pluto rule?', o: ['The underworld', 'The sea', 'The sky', 'The harvest'], a: 0 },
  { id: 'h2', q: 'Who ferries the dead across the river Styx?', o: ['Charon', 'Cerberus', 'Hermes', 'Orpheus'], a: 0 },
  { id: 'h3', q: 'How many heads does Cerberus usually have?', o: ['Three', 'Two', 'Seven', 'Nine'], a: 0 },
  { id: 'h4', q: 'In which year did the Berlin Wall come down?', o: ['1989', '1991', '1985', '1979'], a: 0 },
  { id: 'h5', q: 'Which civilisation built Machu Picchu?', o: ['Inca', 'Maya', 'Aztec', 'Olmec'], a: 0 },
  { id: 'h6', q: 'Who painted the ceiling of the Sistine Chapel?', o: ['Michelangelo', 'Leonardo da Vinci', 'Raphael', 'Donatello'], a: 0 },
  { id: 'h7', q: 'Which ancient wonder stood in Alexandria?', o: ['The Lighthouse', 'The Colossus', 'The Hanging Gardens', 'The Mausoleum'], a: 0 },
  { id: 'h8', q: 'In which year did the Second World War end?', o: ['1945', '1939', '1918', '1950'], a: 0 },
  { id: 'h9', q: 'What is the Greek name of the god the Romans called Pluto?', o: ['Hades', 'Ares', 'Hermes', 'Cronus'], a: 0 },
  { id: 'h10', q: 'Which river of the underworld makes the dead forget?', o: ['Lethe', 'Styx', 'Acheron', 'Phlegethon'], a: 0 },

  // technology and crypto
  { id: 't1', q: 'What does CPU stand for?', o: ['Central processing unit', 'Core power unit', 'Computer program utility', 'Central pixel unit'], a: 0 },
  { id: 't2', q: 'Who published the Bitcoin white paper under a pseudonym?', o: ['Satoshi Nakamoto', 'Vitalik Buterin', 'Hal Finney', 'Nick Szabo'], a: 0 },
  { id: 't3', q: 'How many bits are in one byte?', o: ['8', '4', '16', '10'], a: 0 },
  { id: 't4', q: 'What is the smallest unit of SOL called?', o: ['Lamport', 'Satoshi', 'Wei', 'Gwei'], a: 0 },
  { id: 't5', q: 'Which language runs natively in web browsers?', o: ['JavaScript', 'Python', 'Rust', 'Java'], a: 0 },
  { id: 't6', q: 'What does HTTP stand for?', o: ['Hypertext Transfer Protocol', 'High Traffic Text Protocol', 'Hyperlink Text Transport Path', 'Host Transfer Type Protocol'], a: 0 },
  { id: 't7', q: 'In binary, what is 1 + 1?', o: ['10', '2', '11', '1'], a: 0 },
  { id: 't8', q: 'Who created the Linux kernel?', o: ['Linus Torvalds', 'Richard Stallman', 'Dennis Ritchie', 'Ken Thompson'], a: 0 },
  { id: 't9', q: 'What is the maximum supply of bitcoin?', o: ['21 million', '100 million', '18 million', 'Unlimited'], a: 0 },
  { id: 't10', q: 'Which data structure works first in, first out?', o: ['Queue', 'Stack', 'Tree', 'Hash map'], a: 0 },

  // music, film, games
  { id: 'm1', q: 'How many strings does a standard guitar have?', o: ['Six', 'Four', 'Five', 'Seven'], a: 0 },
  { id: 'm2', q: 'How many keys does a full-size piano have?', o: ['88', '76', '61', '100'], a: 0 },
  { id: 'm3', q: 'Which band released "The Dark Side of the Moon"?', o: ['Pink Floyd', 'Led Zeppelin', 'Queen', 'The Doors'], a: 0 },
  { id: 'm4', q: 'In chess, which piece can only move diagonally?', o: ['Bishop', 'Rook', 'Knight', 'King'], a: 0 },
  { id: 'm5', q: 'Which note is the usual tuning reference at 440 Hz?', o: ['A', 'C', 'E', 'G'], a: 0 },
  { id: 'm6', q: 'How many squares are on a chessboard?', o: ['64', '48', '81', '100'], a: 0 },
  { id: 'm7', q: 'Who directed "Pulp Fiction"?', o: ['Quentin Tarantino', 'Martin Scorsese', 'Stanley Kubrick', 'David Fincher'], a: 0 },
  { id: 'm8', q: 'Which composer wrote the "Ninth Symphony" with the "Ode to Joy"?', o: ['Beethoven', 'Mozart', 'Bach', 'Brahms'], a: 0 },

  // numbers and words
  { id: 'n1', q: 'What is the square root of 144?', o: ['12', '14', '11', '16'], a: 0 },
  { id: 'n2', q: 'How many sides does a hexagon have?', o: ['Six', 'Five', 'Seven', 'Eight'], a: 0 },
  { id: 'n3', q: 'What is 7 × 8?', o: ['56', '54', '48', '64'], a: 0 },
  { id: 'n4', q: 'Which is the only even prime number?', o: ['2', '0', '4', '6'], a: 0 },
  { id: 'n5', q: 'How many degrees are in a right angle?', o: ['90', '45', '180', '60'], a: 0 },
  { id: 'n6', q: 'What is the Roman numeral for 50?', o: ['L', 'C', 'D', 'V'], a: 0 },
];
